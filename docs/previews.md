# Docker Previews and AI Verification

> **CẢNH BÁO DỮ LIỆU TEST:** Mọi môi trường preview dùng cơ sở dữ liệu dùng chung là **dữ liệu test, không phải môi trường thật**. Dữ liệu được gắn tiền tố `ik<todo>r<vòng>-`; hệ thống chỉ seed và tuyệt đối không migrate/reset schema.

---

## 1. What Changed (Local Docker Preview)

`intec-kit` replaced its legacy remote PaaS preview integration with a **self-hosted local Docker preview provider** built and orchestrated directly on the host machine:

- **Direct host builds from `git archive <head-sha>`:** Previews are built locally via `docker buildx` inside a dedicated, resource-capped `docker-container` builder (`intec-preview-builder`) from a clean commit archive rather than pushing drafts to a remote build server.
- **Single local HTTPS reverse proxy (Caddy):** One `intec-preview-proxy` container serves all active previews over TLS (`tls internal`) on `proxyPort` (default `9543`) with shared basic auth (`0600` credentials) and `x-intec-image-digest` response headers.
- **No webhooks, no `pr-draft` phase:** Removed external webhook listeners, remote deployment UUID polling, and external connection settings UI. The PR reaches **Ready** once the AI tester passes, rebase succeeds, and `pr-in-use` passes. There is no separate intec review step: the worker skill (default `ak-vibe`) reviews its own work and may already have opened a draft PR on the branch, which intec reuses and turns ready instead of opening a second one.
- **4-tier capacity & 13-state lifecycle:** Unified resource limits (`intec-preview.slice` 10 GB RAM ceiling → `cpu_budget` → `build` → `run`), host pre-build lint gate, explicit `` ```yaml verify `` brief contracts, and append-only `preview-journal.jsonl`.

---

## 2. The `preview:` Block (`~/.config/intec/projects.yaml`)

Opt in per project by adding a `preview:` block in `~/.config/intec/projects.yaml`:

```yaml
version: 1
capacity:
  cpu_budget: 3
  disk_floor_gb: 25
  max_running_previews: 3
  port_band: [3100, 3999]
  agent_memory_budget_gb: 8
sessions:
  - name: tms-web
    cwd: ~/tuan-vu/tms-web
    role: dev
    preview:
      previewBaseDomain: 192.168.1.75.sslip.io
      proxyPort: 9543
      backendNetwork: tms_application_default
      backendHost: host.docker.internal:50051
      tenantHostPrefix: intectest
      base: dev
      basePath: /tms
      healthPath: /tms/login
      loginPath: /tms/login
      apiOnly: false
      dockerfile: Dockerfile
      port: 4700
      envFile: ~/.config/intec/stacks/tms-web.env
      buildArgsPublic:
        - NEXT_PUBLIC_API_URL
      submodules: archive
      testAccountFile: ~/.config/intec/test-accounts/tms-web.json
      testBackend: tms
      sharedDb:
        mongo:
          requiredReadOnly: true
          readOnlyUriEnv: MONGO_TEST_RO_URI
      forbiddenAreas:
        - real payment provider
      previewTimeoutMin: 40
      previewBuildQueueTimeoutMin: 180
      previewKeepHours: 4
      maxTestRounds: 3
      tlsFallbackInsecure: false
      build:
        cpu: 2
        memoryGb: 3
      run:
        cpu: 1.5
        memoryGb: 2
        pidsLimit: 256
        nofile: 4096
        tmpfs:
          - /tmp
          - /app/.next/cache
```

### Full Field Reference

| Field | Default | Meaning |
| --- | --- | --- |
| `previewBaseDomain` | `<lan-ip>.sslip.io` | Base domain used to construct `<tenant>.t<todo>.<previewBaseDomain>` |
| `proxyPort` | `9543` | Single host port published by the Caddy proxy container |
| `backendNetwork` | required | Docker network the preview container joins to reach backend services |
| `backendHost` | — | Optional `host:port` probed for DNS/TCP connectivity before testing (e.g. `tms-be:50051`) |
| `tenantHostPrefix` | project alias | Valid DNS label (`[a-z0-9-]+`) prepended to preview hostname |
| `base` | `main` | Base branch for rebase before push and PR target |
| `healthPath` | `basePath` or `/` | Path probed for HTTP 2xx on container startup |
| `loginPath` | — | Optional app login endpoint checked during smoke probe |
| `apiOnly` | `false` | When `true`, requires `GET /healthz` returning `{ commit, imageDigest, builtAt }` |
| `basePath` | `''` | Sub-path where the app is mounted (e.g. `/tms`) |
| `dockerfile` | `Dockerfile` | Dockerfile path relative to repository root |
| `port` | `3000` | Internal container port proxied by Caddy (never published to host) |
| `envFile` | — | Path to `0600` env file passed via `--env-file` at `docker run` |
| `buildArgsPublic` | `[]` | Allowlisted public `--build-arg` names (`NEXT_PUBLIC_*` / `VITE_PUBLIC_*` only) |
| `submodules` | `'off'` | `'off' \| 'archive'` — when `'archive'`, copies checked-out submodules into build context |
| `testAccountFile` | required | `0600` JSON/env file holding `QA_USERNAME` and `QA_PASSWORD` |
| `testBackend` | required | Slot key serializing AI testers per shared backend (`1` tester at a time per key) |
| `sharedDb.mongo` | — | `{ requiredReadOnly: true, readOnlyUriEnv }` — enforces read-only Mongo credential |
| `forbiddenAreas` | `[]` | Areas the AI tester must not mutate; ACs touching them block |
| `previewTimeoutMin` | `40` | Active `docker buildx` execution timeout in minutes (slot wait excluded) |
| `previewBuildQueueTimeoutMin` | `180` | Max minutes waiting for a build/capacity slot (`null` disables) → `blocked · capacity` |
| `previewKeepHours` | `4` | Hours to retain a `blocked` preview container/log before reaping (`pr-closed` reaps immediately) |
| `maxTestRounds` | `3` | Maximum AI test rounds before `blocked · test-fail` |
| `tlsFallbackInsecure` | `false` | Per-project fallback allowing `-k` only when Caddy CA trust is unavailable (recorded in `verdict.md`) |
| `build` | `{ cpu: 2, memoryGb: 3 }` | CPU and RAM caps applied to `intec-preview-builder` |
| `run` | `{ cpu: 1.5, memoryGb: 2, pidsLimit: 256, nofile: 4096 }` | Per-container runtime limits (`tmpfs`, `user`, `pidsLimit`, `nofile`) |

### Rejected Legacy Fields & Config Keys

The following legacy remote-PaaS fields and config keys are **removed and explicitly rejected** at parse time with `PreviewConfigError` and migration guidance (never silently ignored):

- Legacy external PaaS project config block key (must be migrated to `preview:`)
- `appUuid`
- `fallbackPollMin`
- `previewHostTemplate`
- `httpsPort` (replaced by `proxyPort`, default `9543`)
- Legacy state/API/verdict fields removed from the model: `deploymentUuid`, `beDeploymentUuid`, `deploymentUrl`, `pr-draft`, and `containerId` in `todos.yaml`.

---

## 3. Host Requirements

- **OS & Docker cgroup driver:** Linux host with Docker (`overlay2`) configured to use the `systemd` cgroup driver (`CgroupVersion=2`).
- **Systemd slice `/etc/systemd/system/intec-preview.slice`:** Enforces the 10 GB hard ceiling across all preview and builder containers (`MemoryHigh=9G`, `MemoryMax=10G`, `MemorySwapMax=0`, `CPUQuota=300%`, `TasksMax=2048`). See §15 for the exact unit file.
- **Disk floor on `DockerRootDir`:** Preflight measures the filesystem hosting `DockerRootDir` (e.g., `/mnt/data/docker`, not `/`) and requires `max(capacity.disk_floor_gb, imageSizeGb * 3)` free (default `disk_floor_gb = 25`).
- **Proxy port:** Single host port `proxyPort` (default `9543`) available for `intec-preview-proxy`. Stop/remove any legacy host proxy/sentinel containers occupying conflicting ports (see §10).

---

## 4. Architecture & Trust Boundary

Worker-authored code (application code, `Dockerfile`, scripts) is treated as **untrusted**:

- **Build isolation:** Source is exported via `git archive <head-sha>` into a clean temporary directory after verifying `git status --porcelain` is clean. The build context never contains `.git`, host `node_modules`, `evidence/`, build logs, or `.env*` files.
- **No secret leakage at build time:** `--build-arg` only permits public frontend flags (`NEXT_PUBLIC_*` / `VITE_PUBLIC_*`). Secrets are never passed via `-e KEY=VAL` on argv or `--build-arg`.
- **Container hardening at `docker run`:**
  - Mandatory: `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only` (with explicit `--tmpfs` paths such as `/tmp`), non-root `--user`, `--pids-limit`, `--ulimit nofile`, `--cgroup-parent=intec-preview.slice`, and `--env-file` verified `0600`.
  - Forbidden: `--privileged`, host bind mounts (`-v`), `--network host`, and `-p` host port publishing on any preview container.
- **Network & DB boundary:** Preview containers join `backendNetwork` to reach backend/test services. Any shared Mongo connection must use a **read-only credential**; seed scripts are restricted to the `ik<todo>r<round>-` prefix.
- **Single ingress proxy:** Only `intec-preview-proxy` (Caddy) publishes `proxyPort` (`9543`) and routes `<tenant>.t<todo>.<previewBaseDomain>` to the active container over the Docker network.

---

## 5. Lifecycle Matrix, Docker Labels & Restart Reconcile

### State × Resource Matrix

| State | Preview container | Image (current / previous round) | Build log (`0600`) | Proxy route | Seed data (`ik<todo>r<round>-`) | Active slot held |
| --- | --- | --- | --- | --- | --- | --- |
| `queued` | None | None (or previous if retry) | None | None | None | None (waiting `worker`) |
| `running` | None (or previous if rerun) | None / previous | None / previous | None / previous | None / previous | `worker` |
| `linting` | None | None / previous | None / previous | None / previous | None / previous | None (`previewBuild` not acquired yet) |
| `fixing` | Kept for inspection or removed before rebuild | Current + previous | Kept | Kept if container alive | Kept | `worker` |
| `building` | Old container `rm -f` before new run | Building new tag; previous kept | Writing | Old until swap or none | Previous kept | `slots.previewBuild` + `cpu_budget` |
| `starting` | Newly created (health + seed + smoke) | Current + previous | Complete | Single route swapped/created | Seed runs after up, before smoke | `previewBuild` released |
| `testing` | Running | Current + previous | Kept | Active | In use | `testBackend` (tester slot) |
| `reviewing` | Running (kept after PASS) | Current + previous | Kept | Active | Kept | None (rebase, push, PR) |
| `pr_open` | Running | Current + previous | Kept | Active | Kept | None (waiting CI) |
| `ready` | Kept until PR merge or close | Current + previous | Kept | Active | Kept | None |
| `blocked` | Kept `previewKeepHours` (4h), then reaped (`pr-closed` reaps immediately) | Kept until TTL 4h, then cleaned | Kept until cleanup | Kept until cleanup | Kept until cleanup | None (all slots released) |
| `merged` | Removed (`rm -f`) | Removed | Deleted | Removed | Cleaned / expired | None |
| `cancelled` | Removed (`rm -f`; build killed `<= 30s`) | Removed | Deleted | Removed | Cleaned | None (released immediately) |

### Mandatory Docker Labels

Every preview container and image carries four labels:

| Label | Value | Purpose |
| --- | --- | --- |
| `intec.preview` | `"1"` | Identifies preview resources (distinct from QA `intec.qa=1`) required by `stack reap` |
| `intec.todo` | `"<id>"` | Binds resource to owning todo for isolated reaping and restart reconciliation |
| `intec.round` | `"<n>"` | Distinguishes build/run rounds (`intec-preview/<alias>:t<todo>-r<round>-<sha12>`) |
| `intec.image_digest` | `"sha256:..."` | Read by Caddy proxy to inject `x-intec-image-digest` into every HTTP response |

### Restart Reconciliation

On the first `intec todo run` pass after a restart, `reconcilePreviewContainers` compares `todos.yaml`, `preview-journal.jsonl`, and live Docker labels:

- Todo in an active preview phase with a matching container → **adopted** with its existing state and round preserved (never duplicated).
- Todo already `merged` or `cancelled` (or unknown) with leftover labeled containers → `docker rm -f` + remove stale images.
- Containers without `intec.preview=1` (e.g. unrelated or unlabeled stacks) → **never touched**, only logged.
- Unreconcilable mismatch between Docker labels and `todos.yaml`/journal → `blocked · reconcile`, logged only, **never auto-deleted**.

---

## 6. Access Control & Security

- **Caddy Basic Auth (`0600`):** A single shared basic auth credential protects all preview URLs on `proxyPort` (`9543`). Requests without valid credentials receive `401`. Proxy access logs record username only and **never** log the `Authorization` header.
- **"Mở preview" button (Dashboard):** Notifications and public JSON/HTML/Kanban cards include the credential-free `previewUrl` and `basicAuthUser` only—never the password. Authenticated Dashboard users click **"Mở preview"** (`POST /api/todos/:id/preview-access`), which reads the `0600` credential file server-side.
- **30-day & offboard rotation:** Rotate the shared basic auth password every 30 days and immediately when team members offboard via:
  ```bash
  intec preview rotate-auth
  ```
  Caddy reloads immediately and old credentials return `401`.
- **Secret redaction:** Logs, tail excerpts, and notifications pass through `redactSecrets`, masking env secrets (`*_SECRET`, `*_TOKEN`, `*_PASSWORD`, `*_PASS`, `*_KEY`, `*_DSN`, `*_URI`), `Authorization: Bearer|Basic ...`, `Bearer ...` tokens, embedded URL credentials (`https://user:pass@`), and database connection URIs (`mongodb://`, `mongodb+srv://`, `postgres://`, `postgresql://`, `redis://`, `mysql://`).

---

## 7. Queue Flow & `blocked_reason` Codes

### End-to-End Flow

1. **Preflight & Lint (`work-done`):** Verify `--after` backend readiness, clean worktree (`git status --porcelain`), valid `` ```yaml verify `` block, and run the host lint gate (up to 5 retries, 10m timeout, `--fix` forbidden).
2. **Disk & Slot Admission:** Check `DockerRootDir` free space (`max(disk_floor_gb, imageSizeGb * 3)`). Conditionally prune build cache only when idle. Acquire FIFO `slots.previewBuild` (1) + `capacity.cpu_budget` + `maxRunningPreviews` (`3`) room.
3. **Build (`building`):** Export `git archive <head-sha>`, run `docker buildx` under `intec-preview-builder` (`--cgroup-parent=intec-preview.slice`, 40m active timeout, 10m stall detection).
4. **Start, Seed & Smoke (`starting`):** `docker rm -f` previous-round container before `docker run`; attach single Caddy route `<tenant>.t<todo>.<previewBaseDomain>`; verify backend DNS/connectivity, `/healthz` (if `apiOnly`), seed (`ik<todo>r<round>-`), and smoke probe.
   - Exit `!== 0` within first 60s (non-OOM/non-daemon) → `starting → fixing` (consumes 1 test round; at round 3 → `blocked · test-fail`). OOM (`137`) or daemon error → `blocked · infrastructure` (0 rounds).
5. **AI Tester (`testing`):** Acquire `testBackend` slot (wait excluded from `previewTimeoutMin`), run `api` & `ui` checks, enforce `x-intec-image-digest` and evidence rules, write `plans/reports/verdict.md`. `FAIL` < max rounds → `fixing`; `FAIL` at max rounds → `blocked · test-fail`; `inconclusive` → 0 rounds consumed.
6. **Rebase, Push/PR & CI (`reviewing → pr_open → ready`):** Right after the tester passes, rebase onto `base`: no diff change skips smoke; diff change re-runs smoke; conflict → `blocked · rebase`. Check `pr-in-use`, then push with `--force-with-lease` pinned to the remote head fetched in this pass, so commits on the remote that the worktree lacks are never overwritten (→ `blocked · push`). Reuse the branch's open PR only when it lives in the same repo (fork → `blocked · pr-foreign`) and targets `base` (→ `blocked · pr-base-mismatch`); a draft PR is turned ready with `gh pr ready`; with no PR, create one Ready PR (`gh pr create` called at most once). The owning code is `rebaseAndPush` in [src/preview.ts](../src/preview.ts) and `ensureReadyPr` in [src/preview-runner.ts](../src/preview-runner.ts). Poll CI (cap 4 CI rounds) and PR merge/close (`pollOpenPrStates`, default 5m; 3 consecutive `gh` errors warn without deleting preview).

### Canonical `blocked_reason` Codes

The list is owned by `BLOCKED_REASONS` in [src/preview-lifecycle.ts](../src/preview-lifecycle.ts).

| # | `blocked_reason` | Trigger | Resources retained | How to recover (`retry`/`unblock`) | Counter consumed? |
| --- | --- | --- | --- | --- | --- |
| 1 | `preview-config` | Dirty worktree, backend/tenant DNS failure, missing Mongo read-only credential, seed failure, API-only missing `/healthz`, invalid `preview:` config | Preview (if started) + `0600` log for 4h | Fix config/worktree/`/healthz` then `retry` | None (`0`) |
| 2 | `infrastructure` | `docker buildx` fail, 40m timeout / 10m stall, `OOMKilled` (`137`), Docker daemon error | Container (if any) + `0600` log for 4h; slots released | Inspect redacted log/host then `retry` | None (`0`) |
| 3 | `proxy` | Caddy proxy dead/unhealthy, route reload failure, proxy auth fault | Container + log for 4h; other hosts isolated | Restart/fix `intec-preview-proxy` then `retry` | None (`0`) |
| 4 | `lint` | 5 consecutive lint failures or 10m lint timeout | No new container/image; lint log kept | Fix lint errors/script then `retry` | Lint counter only (cap `5`) |
| 5 | `push` | `git push` failure (auth, network, protected branch) | Preview container, log & seed kept | Fix git auth/network/rules then `retry` | None (`0`) |
| 6 | `rebase` | `git rebase` conflict against base branch | Preview + log kept 4h | Resolve conflicts manually then `retry` | None (`0`) |
| 7 | `ci` | PR CI fails for code reasons 4 times (infra CI failures cost `0`) | Preview + log kept 4h | Fix CI issue then `retry` | CI counter only (cap `4`) |
| 8 | `test-fail` | AI tester `FAIL` (or downgraded missing-evidence `PASS`, or `<60s` crash) on round `3/3` | Preview + log + `verdict.md` + `evidence/` kept 4h | Inspect `verdict.md`, fix brief/code then `retry` | Test counter only (cap `3`) |
| 9 | `review` | Legacy only: the removed two-session review had blocked this todo before the upgrade; nothing sets it any more | Preview + log kept 4h | Address the old findings, then `unblock` | None (`0`) |
| 10 | `pr-closed` | Open PR closed externally without merging | **Container & route reaped immediately** | Reopen PR or open new todo/branch | None (`0`) |
| 11 | `pr-in-use` | Branch or PR already owned by another todo at push time | Preview + log kept 4h; no push overwrite | Close/release other todo or rename branch then `retry` | None (`0`) |
| 11a | `pr-foreign` | The branch's open PR comes from a fork, so intec cannot push to it | Preview + log kept 4h | Close that PR, then `unblock` so intec opens one in the repo | None (`0`) |
| 11b | `pr-base-mismatch` | The branch's open PR targets another base than the project's `base` | Preview + log kept 4h | `gh pr edit <n> --base <base>`, then `unblock` | None (`0`) |
| 12 | `capacity` | Static job requirements exceed host ceilings (e.g. `build.cpu > cpu_budget`) or `previewBuildQueueTimeoutMin` exceeded | Slots released; no build started | Adjust capacity/load then `retry` | None (`0`) |
| 13 | `disk` | `DockerRootDir` free space below floor even after idle build-cache prune | **`0` `docker build` calls** | Free disk on `DockerRootDir` (`>= 25 GB`) then `retry` | None (`0`) |
| 14 | `verify-spec` | Missing, malformed, or incomplete `` ```yaml verify `` block (`id`/`type`/`api\|ui` fields) | **`0` `docker build` calls** | Fix `` ```yaml verify `` block in brief then `retry` | None (`0`) |
| 15 | `reconcile` | Restart reconciliation detects irreconcilable state vs Docker labels | **Logged only; never auto-deleted** | Inspect `intec todo stack list`, resolve manually, then `retry`/`reap` | None (`0`) |

---

## 8. Tester Contract, Seed Rules & `verdict.md`

### Tester Environment & TLS

- Fresh agent session (`pi -p`, overridable via `INTEC_TESTER_COMMAND`) inside the todo worktree, serialized per `testBackend`.
- Environment receives `QA_BASE_URL`, `QA_USERNAME`, and `QA_PASSWORD` (never printed in prompts, logs, or reports).
- Tester trusts Caddy's exported internal CA certificate. Global TLS disablement is forbidden; `tlsFallbackInsecure: true` is strictly per-project and recorded as `tls: ignored` (otherwise `tls: caddy-internal`).

### Shared Test-Data Seed Rules

> **CẢNH BÁO DỮ LIỆU TEST:** Mọi môi trường preview dùng cơ sở dữ liệu dùng chung là **dữ liệu test, không phải môi trường thật**. Dữ liệu được gắn tiền tố `ik<todo>r<vòng>-`; hệ thống chỉ seed và tuyệt đối không migrate/reset schema.

- Seed runs **after** container startup and **before** smoke probe; seed failure transitions to `blocked · preview-config` (`0` rounds).
- Every created record must carry prefix `ik<todo>r<round>-`.
- Any `UPDATE` or `DELETE` inside seed scripts must include a `WHERE` filter scoped to `ik<todo>r<round>-`.
- Seeded data remains intact until preview cleanup (never deleted immediately after `PASS`).
- Never run schema migrations or database resets from preview containers; backend schema drift (`schema_fingerprint` mismatch) marks the run `inconclusive` (`0` rounds).

### `plans/reports/verdict.md` Required Headers & Evidence Rules

Required `key: value` headers at the top of `plans/reports/verdict.md`:

- `todo`, `project`, `branch`, `tested_sha`, `preview_host`
- `image_digest`, `context_digest`, `env_fingerprint`
- `round`, `tester_model`, `test_account`, `time`
- `be_sha`, `be_image_digest`, `schema_fingerprint`
- `base_sha` (mandatory after rebase), `submodules`, `tls` (`caddy-internal | ignored`), `lint` (`pass | none`)
- `data_prefix` (`ik<todo>r<round>-`), `db_state` (`shared` — *dữ liệu test, không phải môi trường thật*), `not_tested`, `overall`
- `degraded` (mandatory when `capacity.slice === 'none'`)

Followed by one table row per AC:

```markdown
| AC-1 | PASS | GET /api/todos/116 | evidence/ac1-api.txt | 200 & ready | 200 & ready |
```

Evidence enforcement:

- **`type: api`:** Must cite an evidence file with request/response summary, HTTP status code, response body sha256, and `x-intec-image-digest` matching `image_digest`. Missing evidence downgrades `PASS` to `FAIL`.
- **`type: ui`:** Must cite a non-empty screenshot file (`size > 0`, `mtime` within the round window; mandatory for login ACs) plus DOM/selector verification evidence. Missing evidence downgrades `PASS` to `FAIL`.
- **Inconclusive conditions (0 rounds consumed):** Missing header field, `tested_sha !== headSha`, `schema_fingerprint` change between rounds, `x-intec-image-digest` mismatch, assertion on another round's prefix, dirty worktree after test, or non-zero tester exit.

---

## 9. Build Logs

- **Path & permissions:** `~/.config/intec/preview-logs/<todo>-r<round>.log` (outside git worktrees), file mode `0600`.
- **Retention & tail:** Displayed output is tailed to at most **2 MB** and redacted via `redactSecrets`. Build log files are deleted automatically when the preview is reaped (`merged`, `cancelled`, or expired `blocked`).
- **HTTP route:** `GET /api/todos/:id/preview-log?round=<n>` (session-authenticated; rejects unauthenticated requests with `401`, validates numeric `:id` and optional numeric `round`, never accepts filesystem paths, blocks `../` path traversal with `400`/`403`).

---

## 10. Onboarding, Stacks & Offboarding

### Onboarding (`intec preview plan <repo>`)

Run a dry-run analysis first (writes nothing until explicitly confirmed):

```bash
intec preview plan /path/to/repo [--tenant <label>] [--preview-domain <domain>]
```

The planner inspects and reports:
1. Port, `basePath`, `healthPath`, `loginPath`, `apiOnly` (`/healthz` check), Dockerfile, `.env` variable names (names only), and `lint`/`typecheck` scripts.
2. External dependency inventory (`stub-or-disable` by default, `build-for-test`, or explicit human-approved `keep-original`).
3. Private submodule handling (`submodules: archive | off`).
4. Host `/etc/systemd/system/intec-preview.slice` check (prints the unit file and instructs 1-time root install if missing—never invokes `sudo`).
5. Shared DB safety & test-account seeding (`~/.config/intec/stacks/<project>.env` and `testAccountFile` at `0600`).

### Explicit Refusals

Onboarding refuses immediately if:
- Shared Mongo DB is declared/detected without a dedicated read-only user (`sharedDb.mongo.readOnlyUriEnv`).
- Acceptance criteria in briefs omit `type: api | ui` (or `apiOnly: true` repos lack `/healthz`).
- Multi-service `docker-compose` or multi-app monorepos exceed single-app preview scope.
- `tenantHostPrefix` is not a valid lowercase DNS label (`[a-z0-9-]+`).

### Seed-Only Warning & `~/.config/intec/stacks/`

> **CẢNH BÁO DỮ LIỆU TEST:** Mọi môi trường preview dùng cơ sở dữ liệu dùng chung là **dữ liệu test, không phải môi trường thật**. Dữ liệu được gắn tiền tố `ik<todo>r<vòng>-`; hệ thống chỉ seed và tuyệt đối không migrate/reset schema.

Repository files stay secret-free. Real environment files and stack overrides live on the host under `~/.config/intec/stacks/` (`0600`).

### Host Proxy/Sentinel Cleanup & Offboarding

When migrating a host from a legacy PaaS reverse-proxy installation to `intec-preview-proxy`, stop and remove only the legacy host proxy and sentinel containers (`*-proxy`, `*-sentinel`, `*-proxy-logrotate`, `*-proxy-error-pages` on ports `80`/`443`/`9080`/`9443`) and their unused proxy network conflicts. **Never** delete database containers or persistent data volumes during proxy cleanup.

To offboard a project:
1. Remove the `preview:` block from `~/.config/intec/projects.yaml`.
2. Reap any labeled preview containers/images for that project (`intec todo stack reap --apply`).
3. Rotate the shared basic auth credential (`intec preview rotate-auth`).
4. Keep shared test database data intact unless a human explicitly confirms dropping it.

### Pilot Probe & Measurements (IK-26)

Two commands back the real-host pilot (runbook: [pilots/ik-26-tms-web.md](pilots/ik-26-tms-web.md)):

- `intec preview probe <project> [--todo <id>] [--image mongo:7] [--json]` runs `mongosh` in a throwaway container on `backendNetwork`, or inside the network namespace of todo `<id>`'s running preview container (`--network container:<name>`). It reads the URI named by `sharedDb.mongo.readOnlyUriEnv` from `envFile` and passes it through the container environment, never argv. It connects, lists the user's roles, tries one `insertOne` into `__intec_ro_probe` (deleted again if it succeeds) and TCP-checks every Mongo host plus `backendHost`. Verdict `pass` needs the insert to be refused and no built-in write role; `fail` (insert succeeded or a write role is held) and `error` exit 1. The redacted result is saved to `~/.config/intec/preview-probes/<project>.json` (`0600`).
- `intec preview pilot-report <project> [--out <file>] [--json]` reads `preview-builds.jsonl`, the project's preview images, Docker disk, `intec-preview.slice` `memory.current`/`memory.peak`, the saved probe and the queue. It prints build p50/p90/max, image size, disk and slice RAM, recommends `previewTimeoutMin` (`max(p90×1.5, max×1.2)` rounded up to 5 min), `capacity.disk_floor_gb` (`max(25, image×3)`) and `capacity.max_running_previews` (`floor((sliceMax − build.memoryGb − 0.5) / run.memoryGb)`), and ticks the IK-26 DoD.

---

## 11. Backward Compatibility

- Projects in `~/.config/intec/projects.yaml` **without** a `preview:` block keep their exact existing behavior, commands, and `todos.yaml` serialization (`priority` and `preview` keys are omitted when absent).
- Legacy substate values encountered in existing `todos.yaml` files (`pr-draft`, `preview-building`, `ai-testing`, `pr-ready`) are mapped transparently on read (`building`, `building`, `testing`, `ready`). Unrecognized `state`, `preview.phase`, or `blockedReason` values trigger a warning without crashing or dropping todos (`loadTodosTolerant`).
- Any project entry still carrying the deprecated external PaaS config block key is rejected with `PreviewConfigError` and step-by-step migration instructions to `preview:`.

---

## 12. Known Limitations

- Single-container preview per todo; multi-service `docker-compose` previews and multi-repo coordinated previews are out of scope.
- Local Docker daemon on Linux (`systemd` cgroup driver) is required for full `intec-preview.slice` enforcement; hosts without the slice operate in `degraded` mode (per-container caps still apply, `verdict.md` records `degraded`).
- Shared test databases are never reset between runs; tests must stay strictly isolated behind `ik<todo>r<round>-`.
- Tester model resolves from the project's `runner.model`, falling back to the model the todo last ran with.

---

## 13. Troubleshooting

- **`blocked · verify-spec`:** Brief is missing `` ```yaml verify ``, contains invalid YAML, duplicate `id`, missing `type: api|ui`, or missing required `api`/`ui` fields. Fix the brief and run `intec todo unblock <id>`.
- **`blocked · preview-config`:** Check `git status --porcelain` in the worktree, `0600` mode on `envFile`/`testAccountFile`, `backendHost` connectivity on `backendNetwork`, `/healthz` for `apiOnly` apps, or seed error details in `GET /api/todos/:id/preview-log`.
- **`blocked · proxy` / `409` digest mismatch:** Check `docker ps` for `intec-preview-proxy` health and verify container `intec.image_digest` matches the Caddy route digest.
- **`blocked · disk`:** Check `df` on `DockerRootDir` (not `/`) and inspect `intec todo stack list` / `intec todo stack reap --apply`.
- **`capacity.slice: none` (`degraded`):** Install `/etc/systemd/system/intec-preview.slice` (see §15), configure Docker `native.cgroupdriver=systemd`, and reload systemd.

---

## 14. Lifecycle (13 States, Journal & Precedence)

`PreviewState` is a pure projection `projectPreviewState(item, queue)` derived from `todos.yaml` (`state`, `preview.phase`) — there is **no** second state store:

```text
queued | running | linting | fixing | building | starting | testing | reviewing | pr_open | ready | blocked | merged | cancelled
```

### Projection Rules

| `item.state` | `item.preview` / Condition | Projected `PreviewState` |
| --- | --- | --- |
| `cancelled` | any | `cancelled` |
| `blocked` | any | `blocked` |
| `failed` | any | `blocked` (`blockedReason ?? 'infrastructure'`) |
| `approved` | any | `merged` |
| `ready` | any | `queued` |
| `verify-queued` | `!item.preview` | `queued` |
| `dispatching` / `running` | `!item.preview` | `running` |
| `running` | `preview.phase === 'fixing'` | `fixing` |
| `work-done` | `!item.preview` (L1 `verify:`) | `testing` |
| `work-done` | `preview.phase === 'queued'` | `queued` |
| `work-done` | `preview.phase === 'linting'` | `linting` |
| `work-done` | `preview.phase === 'fixing'` | `fixing` |
| `work-done` | `preview.phase === 'building'` | `building` |
| `work-done` | `preview.phase === 'starting'` | `starting` |
| `work-done` | `preview.phase === 'testing'` | `testing` |
| `done` | `preview.phase === 'reviewing'` | `reviewing` |
| `done` | `preview.phase === 'pr_open'` | `pr_open` |
| `done` | `preview.phase === 'ready'` or non-preview `done` | `ready` |
| `done` | `preview.phase === 'merged'` | `merged` |

### `preview-journal.jsonl`, Dedupe, Rotation & Precedence

- **Append-only audit log:** `~/.config/intec/preview-journal.jsonl` records `{ todo, from, to, at, actor, reason, round }` (`actor`: `queue | cli | dashboard | bot:<name>`).
- **Deduplication:** Consecutive identical transitions with key `(todo, from, to, round, actor)` are idempotent and do not append duplicate entries.
- **Rotation:** Automatically rotates at **30 days** or **20 MB**, whichever comes first.
- **Precedence:** `todos.yaml` is authoritative for live state projection; `preview-journal.jsonl` wins for audit history (deleting/editing it never breaks state projection); Docker labels (`intec.preview=1`, `intec.todo`, `intec.round`, `intec.image_digest`) win for physical host resource inventory.
- **Phase timings:** `preview.phases.<phase>` records `{ startedAt, endedAt }`; duration is `endedAt - startedAt`.

---

## 15. Capacity (4-Tier Model & Monitoring)

### 4-Tier Resource Limits

| Tier | Config / Mechanism | Default | Scope & Behavior |
| --- | --- | --- | --- |
| **Tier 1** | `preview.slice` (`/etc/systemd/system/intec-preview.slice`) | `MemoryHigh=9G`, `MemoryMax=10G`, `MemorySwapMax=0`, `CPUQuota=300%`, `TasksMax=2048` | Applied via `--cgroup-parent=intec-preview.slice` to both builder and preview containers. Breach triggers OOM (`137`) → `blocked · infrastructure` (`0` rounds). Missing slice sets `capacity.slice: none` and `degraded` in `verdict.md`. |
| **Tier 2** | `capacity.cpu_budget` | `3` (on 4-core host) | Shared across all `build` and `verify` work. No dynamic throttling to squeeze in; builds queue FIFO until both `slots.previewBuild` (`1`) and `cpu_budget` tokens are free. |
| **Tier 3** | `preview.build` | `cpu: 2`, `memoryGb: 3` | Applied to `intec-preview-builder` (`docker-container` driver). Max `1` concurrent build (`slots.previewBuild = 1`). |
| **Tier 4** | `preview.run` | `cpu: 1.5`, `memoryGb: 2`, `pidsLimit: 256`, `nofile: 4096` | Applied to each preview container at `docker run`. Soft cap `max_running_previews: 3` keeps worst-case RAM `3×2 + 3 + 0.5 = 9.5 GB < 10 GB`. |

### Systemd Slice Unit File (`/etc/systemd/system/intec-preview.slice`)

```ini
[Unit]
Description=intec preview container slice
Before=slices.target

[Slice]
MemoryAccounting=true
CPUAccounting=true
TasksAccounting=true
MemoryHigh=9G
MemoryMax=10G
MemorySwapMax=0
CPUQuota=300%
TasksMax=2048
```

Because systemd maps dashes in slice names to hierarchy, `intec-preview.slice` lives at
`/sys/fs/cgroup/intec.slice/intec-preview.slice/` (the parent `intec.slice` is created automatically).
The dashboard only treats the slice as active when `memory.current` exists and `memory.max` is a
finite value: a transient slice with `MemoryMax=infinity` still reports `degraded`.

### Monitoring, Disk Delta & Port Band

- **`docker stats` ring:** Polled every **15 seconds** for running preview containers, stored in a **10-minute per-todo RAM ring buffer**. `/api/capacity` exposes the latest sample, 10-minute max, `memory.current` from `intec-preview.slice`, and `75%` (yellow) / `90%` (red) warning levels. Dead/exited containers return `null` without HTTP errors.
- **Disk delta formula:** `diskDelta = containerSize + imageSize` (measured on `DockerRootDir`).
- **`port_band`:** `capacity.port_band` (`[3100, 3999]`) is strictly reserved for L1 `verify:` stacks (`pickVerifySlot`). Preview containers never allocate from `port_band` and never publish host ports (`-p` forbidden except `intec-preview-proxy`).

---

## 16. Queue

- **Waiting metadata:** Each waiting item reports `position`, `waitingSince`, `priority` (integer, default `0`, higher runs first for `queued` worker slots; `slots.previewBuild` stays strict FIFO by `buildQueuedAt`), and `waitType` (`worker-slot | build-slot | tester-slot | backend-after`).
- **Timeout exclusion:** Time spent waiting for `slots.previewBuild`, `cpu_budget`, `maxRunningPreviews`, or `testBackend` **never** counts against `previewTimeoutMin` (`40m`). Queue waits are bounded separately by `previewBuildQueueTimeoutMin` (`180m` default, `null` disables).
- **Queue controls:** `pause` / `resume` (global or per-project, persisted in `todos.yaml`), `cancel` (from any state except `merged`, killing active build process group + container in `<= 30s`), `retry`/`unblock` (`blocked → queued`), and `priority`. Active builds finish normally when paused; no new dispatches or builds start.
- **Audit `actor`:** Every queue mutation writes `preview-journal.jsonl` with `actor` (`queue | cli | dashboard | bot:<name>`). `actor` is audit-only (no RBAC).
- **Build ETA formula:** `etaSec` is the **p50 (median)** of the last **20** successful builds for that project (`~/.config/intec/preview-builds.jsonl`). Projects with **fewer than 5 samples** report `null` (rendered as `—` in UI).

---

## 17. Lint Gate

### Pipeline Order

```text
worker (clean commit) → lint → build → start → seed → smoke → test → rebase → push/PR → CI
```

- **`verify:` (L1) vs `lint` (pre-build gate):** `verify:` executes a project's 5 declared harness commands (`up/health/seed/test/down`) using `port_band`. `lint` runs the target repo's `lint` and `typecheck` scripts on the host worktree **before** `docker build` so syntax/type errors fail in seconds instead of wasting a 20–30 minute image build.
- **Execution rules:** Ensures lockfile dependencies exist on host, runs `lint`/`typecheck` **without `--fix`** (10-minute timeout → `blocked · lint`), asserts `git diff` remains empty (`inconclusive` if modified), and skips cleanly with `lint: none` in `verdict.md` if the repo declares neither script.
- **On lint failure:** Makes **`0` `docker build` calls**, increments `counters.lint`, and sends the first N error lines back to the worker (`fixing`).

### Independent Counters

| Counter | Cap | Reset condition | On cap reached | Notes |
| --- | --- | --- | --- | --- |
| `counters.test` | `3` | Manual `retry` / `unblock` | `blocked · test-fail` | Never incremented by lint, CI, or infra errors |
| `counters.lint` | `5` | `lint` passes (`linting → building`) or manual `retry` / `unblock` | `blocked · lint` | Tracks consecutive lint fix failures |
| `counters.ci` | `4` | CI passes (`pr_open → ready`) or manual `retry` / `unblock` | `blocked · ci` | Infra CI failures consume `0` |

---

## 18. Verify Contract (`yaml verify`, Evidence, `/healthz` & Agent Recipe)

### Brief `` ```yaml verify `` Schema

Every todo brief targeting a `preview:` project must embed a fenced `` ```yaml verify `` block with at least one AC (`id` unique, `type: api | ui`). Missing/invalid YAML, missing `id`/`type`, or missing type-specific fields yields `inconclusive` + `blocked · verify-spec` (`0` rounds, `0` builds).

#### Example 1 — `type: api`

````markdown
```yaml verify
verify:
  - id: AC-API-01
    type: api
    method: GET
    path: /api/todos/116
    expectStatus: 200
    jsonPath: "$.lifecycleState == 'ready'"
    auth: app-login
```
````

#### Example 2 — `type: ui`

````markdown
```yaml verify
verify:
  - id: AC-UI-01
    type: ui
    steps:
      - "Open /todos?view=kanban"
      - "Filter by project tms-web"
    selector: "[data-kanban-col='ready']"
    expectText: "dữ liệu test, không phải môi trường thật"
    screenshot: true
```
````

### `/healthz` & `x-intec-image-digest`

- **Every preview response (Web & API):** Caddy reads the container's `intec.image_digest` label and injects `x-intec-image-digest: sha256:...` into every response. Digest mismatch returns `409` / `inconclusive`.
- **API-only projects (`apiOnly: true`):** Must expose `GET /healthz` returning JSON `{ commit, imageDigest, builtAt }`; missing `/healthz` or missing fields blocks immediately as `blocked · preview-config` (`0` rounds).

### Verify a task yourself (agent recipe)

Use these 3 copy-paste steps to independently verify any todo's live preview without opening its worktree:

```bash
# 1. Hit the live preview via Caddy HTTPS proxy and capture headers (including x-intec-image-digest)
curl -fsS -i -u "$QA_USERNAME:$QA_PASSWORD" \
  "https://<tenant>.t<todo>.<previewBaseDomain>:9543/healthz"

# 2. Read intec's authoritative detail JSON (or CLI equivalent) and verdict.md
curl -fsS -b cookies.txt "http://127.0.0.1:4317/api/todos/<todo>" | jq '{lifecycleState, preview}'
intec todo show <todo> --json | jq '{lifecycleState, preview}'
# (Inside checkout/worktree if accessible: inspect plans/reports/verdict.md)

# 3. Compare header x-intec-image-digest from Step 1 against preview.image_digest from Step 2
#    and verify lifecycleState + per-AC evidence in verdictSummary.
```
