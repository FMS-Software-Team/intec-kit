---
name: ik-preview-onboarding
description: "Onboard one repository to self-hosted local Docker previews for the intec queue: run intec preview plan, inspect repo facts, external dependencies, lint scripts, /healthz, verify YAML specs, and intec-preview.slice; after explicit human confirmation, configure ~/.config/intec/stacks/, seed test account (0600), measure the first Docker build, and write the preview: block in ~/.config/intec/projects.yaml. Use when the user asks to onboard a repo to Docker previews, enable AI verify before PR ready, add a preview: block, or offboard a preview project. Do not use for L1 verify commands only (intec todo verify) or multi-service compose stacks."
---

# ik-preview-onboarding — enable local Docker previews for one repo

The queue builds an isolated local Docker preview per task (`git archive <head-sha>` + `docker buildx` + Caddy HTTPS proxy) only for projects carrying a `preview:` block in `~/.config/intec/projects.yaml`. This skill prepares and validates that configuration safely.

## Hard rules

- **Dry-run first.** Never write `~/.config/intec/projects.yaml`, `~/.config/intec/stacks/`, or modify host containers before the human explicitly confirms the printed plan in this conversation.
- **Never print, copy, or commit a secret.** Read secret values only from local files or authorized tools, report `[redacted]` in chat/reports, and keep repo templates secret-free (real env files live in `~/.config/intec/stacks/` with mode `0600`).
- **Never write secrets into `projects.yaml`.** Credentials belong only in `preview.envFile` (`0600`) and `preview.testAccountFile` (`0600`).
- **Never mutate the target repository just to make onboarding pass** (except when explicitly adding `GET /healthz` for `apiOnly: true` in a dedicated task). Onboarding reports and bootstrap scripts live in `plans/reports/` of the `intec` worktree or `~/.config/intec/stacks/`.
- **Do not invoke `sudo` automatically.** If `/etc/systemd/system/intec-preview.slice` is missing, print the unit file and ask the operator to install it with root privileges once.

## Step 1 — Read the repo and print the dry-run plan

Run the planner against the main checkout of the repository (never a temporary task worktree):

```bash
intec preview plan <repo-path> [--tenant <label>] [--preview-domain <domain>] [--proxy-port 9543]
# or inside checkout:
node dist/cli.js preview plan <repo-path> [--tenant <label>] [--preview-domain <domain>] [--proxy-port 9543]
```

Walk the human through every item produced by the plan:

1. **Repo facts** — framework, `port`, `basePath`, `healthPath`, `loginPath`, `apiOnly`, whether tenant is derived from the first hostname label, `Dockerfile`, `.env` variable names (names only), and `lint`/`typecheck` scripts.
2. **External dependency inventory** — every service/URL/key variable classified as `stub-or-disable` (default), `build-for-test`, or `keep-original` (requires explicit human decision when pointing at a shared test service).
3. **Secret warnings** — committed `.env` patterns or keys flagged as warnings only (never copied or printed).
4. **Private submodules** — if `.gitmodules` exists, choose `submodules: archive` (copy checked-out submodule contents into build context) or `submodules: off`, and verify with a test build.
5. **Host systemd slice (`intec-preview.slice`)** — verify `/etc/systemd/system/intec-preview.slice` (`MemoryHigh=9G`, `MemoryMax=10G`, `CPUQuota=300%`) and Docker `CgroupDriver=systemd`. If absent, print the unit file and note that previews run in `degraded` mode until installed by root.
6. **Test DB bootstrap & seed rules** — re-runnable bootstrap/seed plan using prefix `ik<todo>r<round>-` only (never migrating or resetting shared schemas).
7. **Test account seeding** — idempotent upsert generating credentials stored exclusively in `testAccountFile` (`0600`).
8. **Build measurement & exit condition** — first `docker buildx` build duration sets `previewTimeoutMin = ceil(minutes * 1.5)` (minimum `10`, default `40`), with preview up over Caddy HTTPS (`9543`), `x-intec-image-digest` matching image digest, health `2xx`, and test login succeeding.

## Step 2 — Stop at explicit refusals

Refuse immediately and do **not** write `projects.yaml` if any of these hold:

- **Missing Mongo read-only credential:** When `sharedDb.mongo` is declared (or Mongo connection vars exist in `.env.example`/`envFile`), `sharedDb.mongo.readOnlyUriEnv` MUST be configured and backed by a dedicated read-only user. Refuse if missing or writable/admin.
- **AC missing `type: api | ui`:** Every acceptance criterion in brief templates / onboarding specs must declare `type: api` or `type: ui` inside `` ```yaml verify ``. Unclassified ACs cannot be verified and cause `blocked · verify-spec`.
- **API-only repo missing `/healthz`:** When `apiOnly: true`, `GET /healthz` returning `{ commit, imageDigest, builtAt }` is mandatory.
- **Multi-service `docker-compose` or multi-app monorepo:** Out of scope for single-container preview isolation.
- **Invalid `tenantHostPrefix`:** Must be a valid lowercase DNS label (`[a-z0-9-]+`) matching what the app expects from the first hostname label.

## Step 2b — Prepare `verify:`, `/healthz`, lint gate, build timing & seed rules

Before applying configuration, verify these five onboarding checks:

1. **Write `` ```yaml verify `` for each AC:** Convert every acceptance criterion into an entry inside a fenced `` ```yaml verify `` block:
   - `type: api`: `{ id, type: api, method, path, expectStatus, jsonPath?, request?, auth? }` (`auth: none | app-login`).
   - `type: ui`: `{ id, type: ui, steps, selector?, expectText?, screenshot: true }` (at least one of `selector` or `expectText` required; `screenshot: true` required for visual/login ACs).
2. **Check `/healthz` (for `apiOnly: true`):** Confirm `GET /healthz` answers HTTP `200` with JSON `{ commit, imageDigest, builtAt }`. For UI apps (`apiOnly: false`), confirm `healthPath` (e.g. `/demo/login` or `/`) returns `2xx`.
3. **Detect lint & typecheck scripts:** Inspect `package.json` for `lint` and `typecheck` scripts and verify lockfile integrity (`package-lock.json` / `pnpm-lock.yaml` / `yarn.lock`). The host lint gate runs without `--fix` before `docker build` (skipping cleanly with `lint: none` only when neither script exists).
4. **Measure first Docker build:** Run a clean build via `intec-preview-builder` (`git archive <head-sha>` context, `--cgroup-parent=intec-preview.slice`), record duration and `diskDelta = containerSize + imageSize`, and set `previewTimeoutMin` (`>= 10`). Check Dockerfile `NODE_OPTIONS` memory flags against `preview.build.memoryGb`.
5. **Enforce seed prefix isolation:**
   - Every seeded record must use prefix `ik<todo>r<round>-`.
   - Every `UPDATE` / `DELETE` in seed logic must filter with `WHERE` scoped to `ik<todo>r<round>-`.
   - Seed executes after container `up` and before `smoke`; never mutate or reset shared schema.

## Step 3 — Apply, only after explicit human confirmation

> **CẢNH BÁO DỮ LIỆU TEST:** Mọi môi trường preview dùng cơ sở dữ liệu dùng chung là **dữ liệu test, không phải môi trường thật**. Dữ liệu được gắn tiền tố `ik<todo>r<vòng>-`; hệ thống chỉ seed và tuyệt đối không migrate/reset schema.

Confirm once with the human: project alias, `tenantHostPrefix`, `backendNetwork`/`backendHost`, dependency classifications, `sharedDb.mongo.readOnlyUriEnv`, `forbiddenAreas`, and rollback steps. Then apply:

1. **Clear legacy host proxy/sentinel port conflicts (without deleting data):** If legacy host reverse-proxy or sentinel containers (`*-proxy`, `*-sentinel`, `*-proxy-logrotate`, `*-proxy-error-pages` on ports `80`/`443`/`9080`/`9443`) are running, stop and remove only those proxy/sentinel containers and their unused proxy networks. **Never** remove database containers or persistent data volumes.
2. **Ensure `intec-preview-proxy` (Caddy):** Verify the single Caddy proxy container is active on `proxyPort` (`9543`) with `0600` basic auth credentials.
3. **Write `0600` stack env & test account files:**
   - Save runtime secrets to `~/.config/intec/stacks/<project>.env` (`chmod 600`), including `AUTH_TRUST_HOST=true` (and omitting `NEXTAUTH_URL`) for Next.js/next-auth apps so callbacks follow the preview host.
   - Run the idempotent test-account seed and write `testAccountFile` (`~/.config/intec/test-accounts/<project>.json`, `chmod 600`).
4. **Verify read-only Mongo access (when `sharedDb.mongo` is used):** From inside a hardened test container using `--env-file`, verify read succeeds (`findOne`) and write fails (`insertOne` rejected with authorization error). Halt immediately if writes succeed.
5. **Run first build + smoke + `x-intec-image-digest` check:** Verify `curl -u` through Caddy returns `200` on `healthPath` and header `x-intec-image-digest` matches the container's `intec.image_digest` label.
6. **Write `preview:` block to `~/.config/intec/projects.yaml`** (zero secrets inside):

```yaml
preview:
  previewBaseDomain: <lan-ip>.sslip.io
  proxyPort: 9543
  backendNetwork: <docker-network>
  backendHost: <host:port>
  tenantHostPrefix: <tenant-code>
  base: dev
  basePath: /<base>
  healthPath: /<health-path>
  loginPath: /<login-path>
  apiOnly: false
  port: <container-port>
  envFile: ~/.config/intec/stacks/<project>.env
  buildArgsPublic:
    - NEXT_PUBLIC_API_URL
  submodules: off
  testAccountFile: ~/.config/intec/test-accounts/<project>.json
  testBackend: <tenant-code>
  forbiddenAreas:
    - real payment provider
  previewTimeoutMin: <ceil(measured_min * 1.5), >= 10>
  previewBuildQueueTimeoutMin: 180
  previewKeepHours: 4
  maxTestRounds: 3
  build:
    cpu: 2
    memoryGb: 3
  run:
    cpu: 1.5
    memoryGb: 2
    pidsLimit: 256
    nofile: 4096
```

7. **Validate queue parsing:** Run `intec todo list` and confirm zero config errors (`PreviewConfigError`).

## Offboarding

1. Remove the `preview:` block from the project's entry in `~/.config/intec/projects.yaml`.
2. Reap labeled preview containers and images for the project (`intec todo stack list` then `intec todo stack reap --apply`).
3. If decommissioning the host proxy or migrating away from legacy host proxy/sentinel containers, stop and remove only the proxy/sentinel containers (`*-proxy`, `*-sentinel`, `*-proxy-logrotate`, `*-proxy-error-pages`) and unused proxy networks **without deleting database containers or persistent volumes**.
4. Rotate the shared proxy basic auth credential (`intec preview rotate-auth`).
5. **Do NOT drop or reset the shared test database unless a human explicitly confirms dropping it.**
