/ak-cook

# IK-25 — Coolify preview per task + AI test before the PR goes Ready (opt-in per project)

Jira: IK-25 (Story) on vtxsolution.atlassian.net. Spike IK-24 is done; the live pilot on tms-web is IK-26 (ops, NOT part of this task).

## Objective
For projects that opt in with a `coolify:` block, after a worker finishes the queue pushes the task branch, opens a draft PR, asks Coolify (REST API) to build a preview for that PR at the exact head SHA, runs a fresh AI tester agent against the preview using the brief's acceptance criteria, loops worker fixes up to 3 test rounds, then runs the existing two-session review and marks the PR Ready. Projects without a `coolify:` block must behave exactly as today.

## Workspace
Project alias `intec-kit` (the queue appends the real worktree path). Work ONLY inside that worktree.

## Read first
- README.md, DESIGN.md, docs/ (constraints).
- `src/todos.ts` (state machine: `work-done`, `verify-queued`, the optional substates `verify?` / `review?` / `verifySlot?` around lines 200-206, `dispatchItem`, notify), `src/verify.ts` (layer-1 verify, IK-9), `src/projects.ts` (registry `~/.config/intec/projects.yaml`, key `sessions`), `src/dashboard/server.ts` (login/session, all unauthenticated paths 303 to /login), `web/src/pages/settings.tsx`, `tests/`.

## Decisions already made by the PO (do not re-open)
- D1 Integration: the queue talks to Coolify via its REST API (`/api/v1`, Bearer token). MCP is used only by the onboarding skill (agent side). No MCP SDK inside the queue core. The dashboard gets ONE settings section "Coolify connection".
- D2 One preview per task (per PR of the task branch). No shared post-merge environment.
- D3 Only Coolify-enabled projects: worker done -> queue pushes + opens a DRAFT PR; test + review pass -> PR Ready for the PO. Other projects keep today's flow.
- D4 AI test fail -> findings + evidence go back to the worker -> fix -> queue pushes -> new preview build -> retest; max 3 tester runs, then `blocked`. Infrastructure failures (build failed, preview unhealthy, timeout) -> `blocked` and notify the PO immediately, not counted as a round.
- D5 Coolify stays LAN-only. GitHub never calls Coolify. After every queue push, intec itself calls `POST /api/v1/applications/{uuid}/previews` with `pull_request_id`, `git_type: "github"`, `commit: <head SHA>`. Polling the deployment is the PRIMARY path; the Coolify -> intec webhook is only a wake-up accelerator.
- D6 Webhook route: `POST /hooks/coolify/<token>` on intec web (public via the existing cloudflared tunnel). It is the ONLY route that skips login; constant-time token compare; wrong token -> 404.
- D7 One shared backend test instance per project family; only ONE AI tester at a time per test backend (own slot, like `verifySlot`); other todos wait; slot wait time does not count toward any timeout.
- D8 Preview cleanup via API when the PR is merged/closed or the todo is approved; idempotent.
- D9 Test data on the shared test DB is NOT reset. The tester must create new records prefixed `ik<todoId>r<round>-` and assert only on records carrying its own prefix.

## Verified Coolify facts (v4.7.10, real instance, 2026-12-08)
- `POST /api/v1/applications/{uuid}/previews` body `{pull_request_id, git_type, commit, force?, deploy?}` -> 201 with `deployment_uuid` and the preview domain. Calling it again for an existing preview redeploys.
- `GET /api/v1/applications/{uuid}/previews`, `GET|DELETE|PATCH /api/v1/applications/{uuid}/previews/{pull_request_id}`; DELETE -> 200 "deletion request queued", a later GET -> 404.
- `GET /api/v1/deployments/{deployment_uuid}` returns `status` (`queued|in_progress|finished|failed|cancelled-by-user`), `commit` (the real head SHA), `pull_request_id`, `deployment_url`, `is_api`; `logs` is null via API, so use `deployment_url` as the log link for the PO.
- `POST /api/v1/deployments/{uuid}/cancel` works.
- Coolify fetches `refs/pull/<id>/head`, so draft PRs build fine.
- Changing app env vars may trigger a full image rebuild (~15 min); measured preview build time for tms-web: 15-30 min.
- Preview host template must be configurable, e.g. `intectest.pr{{pr_id}}.{{domain}}` (tms-web derives the tenant code from the first hostname label). Previews run behind Traefik on HTTPS port 9443 with a self-signed certificate; the app is served under a base path (`/tms`), `/` returns 404.

## Requirements (numbered, each must be verifiable)
Config and secrets
- R1 Opt-in per project: `coolify:` block inside the project entry in `projects.yaml` with at least `appUuid`, `maxTestRounds` (default 3), `previewTimeoutMin` (default 40, single definition), `fallbackPollMin` (default 5), `basePath`, `healthPath` (default `basePath` or `/`), `httpsPort`, `previewHostTemplate`/`tenantHostPrefix` (optional), `testAccountFile`, `testBackend` (slot key), `forbiddenAreas` (list of plain-text areas the tester must not modify). No block -> queue behaves identically to today (snapshot test). Block present but connection missing/invalid -> `blocked` with reason `coolify-config` at `work-done`; never silently fall back.
- R2 Global Coolify connection (URL, API token, webhook token) stored in a separate file with mode 0600 (e.g. `~/.config/intec/coolify.json`). Dashboard > Settings > "Coolify connection": edit, show token masked `••••1234`, "Test connection" button (version/health call), shows token expiry when known and warns 7 days before. The dashboard API NEVER returns a token. Changing the webhook token makes the old one 404 immediately.
- R2b Test account per project lives in exactly one place: the file referenced by `coolify.testAccountFile` (mode 0600). The queue reads it and injects values into the tester process env; the tester prompt only names the env vars, never values or the file path. The tester never receives the Coolify token, DB credentials or project config files.
- R3 No token/password ever appears in `todos.yaml`, `projects.yaml`, briefs, argv, logs, notify text (grep test with fake secrets).

Queue flow (Coolify projects only) — modelled as an optional substate `preview?: {...}` on the todo, NOT new top-level states
- R4 Only the queue pushes (the worker only commits). At `work-done`: if `verify:` (IK-9) exists run it first; then push, `gh pr create --draft` against the project's base (reuse an existing open PR for the branch), store PR number + head SHA, then call the preview API with that SHA. Every later fix round: push, store new SHA, call the API again. Push / PR / API failure -> `blocked` with reason.
- R5 Webhook route per D6: JSON only, size cap 64 KB, per-IP rate limit, respond 200 fast, record the event to a separate bounded store; the handler never edits `todos.yaml` directly — `todo run` consumes events under the existing lock. Duplicate/out-of-order events are idempotent by `deployment_uuid`; events arriving before the todo has PR/SHA are buffered and replayed; unknown `application_uuid` ignored and logged. Never log the token or the full URL.
- R6 Decide only from REST: deployment belongs to the project's `appUuid`, the todo's `pull_request_id`, and `commit` equals the todo's current head SHA; otherwise ignore it. Healthy = GET `<preview><healthPath>` returns 2xx. "API failing repeatedly" = 3 consecutive failures. Fallback poll every `fallbackPollMin` driven by the existing periodic `todo run`; after an intec restart the first run resumes polling without duplicating rounds.
- R7 Timeout clock: starts when the preview POST succeeds for the current SHA, stops when the deployment reaches `finished`/`failed`; slot wait is not counted; a new SHA resets it. `failed` -> `blocked` (infrastructure) immediately with `deployment_url`. Notify a warning at 75% of the timeout. 401/403 -> `blocked` reason `auth`, distinguishable from network errors. Git auth failure on the Coolify side must surface as `blocked` within 2 polls.
- R8 AI tester: a NEW agent session in the SAME task worktree, in its own tester slot (not a worker slot) limited per `testBackend` (D7). Env: `QA_BASE_URL` = preview host + `httpsPort` + `basePath` (snapshot test: `https://intectest.pr210.tms-web.192.168.1.75.sslip.io:9443/tms`) plus test account vars. The brief of a Coolify project must contain a numbered `## Acceptance criteria` section; missing -> `blocked` before testing. TLS errors are ignored ONLY for hosts matching the project's preview domain; everything else verifies TLS. The tester must not commit; a dirty worktree after the test -> `inconclusive`. The tester prompt includes `forbiddenAreas`; an AC touching a forbidden area is marked BLOCKED (needs a human), not counted as a round. Any AC that would need a per-PR env change is BLOCKED (needs a human).
- R8b Smoke probe before every tester run: HTTPS 200 on `healthPath`, login with the test account succeeds, the session cookie is set, one page after login returns 200. Probe failure -> `blocked` reason `coolify-config`, not counted as a round.
- R8c `verdict.md` (in the worktree report folder) with a machine-readable header: todo id, project, branch, tested SHA, preview host, deployment_uuid, round N/max, tester model, test account username (no password), ISO time with timezone, not-tested scope, `be_sha`, `be_deployment_uuid`, `db_schema_version` (when the project exposes them; otherwise `unknown`), `submodules: on|off`, `tls: self-signed-ignored|verified`, `env_fingerprint` (hash of env names+values, never values), `data_prefix`, `db_state: shared`. One line per AC: `AC-id | PASS/FAIL/BLOCKED | steps | evidence path | expected vs actual`. Overall `pass|fail|inconclusive`. Missing required header fields -> `inconclusive`.
- R8d Evidence is enforced by the queue, not trusted: an AC counts as PASS only if ≥1 evidence file exists, size > 0, mtime inside the test window; AC about login must have a screenshot showing tenant/user. Missing -> FAIL even if the verdict says PASS. The verdict SHA must equal the PR head.
- R8e A FAIL caused by data not carrying this round's prefix, or a backend redeploy / `db_schema_version` change during the run -> `inconclusive`, not counted, rerun.
- R9 FAIL -> findings + evidence sent to the worker (same mechanism as review rounds) -> worker fixes -> queue pushes -> back to R6. At most `maxTestRounds` tester runs (one run = one tester execution, deduped by `deployment_uuid`); a FAIL on the last run -> `blocked` reason `test fail 3/3`. `inconclusive` is handled like an infrastructure block (not counted).
- R10 PASS -> run the existing two-session review honoring the master switch `defaults.review.enabled`; review pass (or review disabled) -> `gh pr ready` + notify the PO "PR ready" with the preview URL. Review asking for changes after a test pass -> worker fixes -> push -> retest (review rounds use the existing review limit, not `maxTestRounds`).
- R11 Cleanup: only `DELETE /applications/{project appUuid}/previews/{todo PR}` is allowed — hard allowlist; any other uuid/resource type is refused (test by injecting a foreign uuid). 404 = already deleted = success. Cleanup errors only warn and never block approve.
- R12 Business rules: PR closed/merged outside the flow -> stop build/test, delete preview, `blocked` reason `PR closed`, notify, never reopen. Foreign commits on the branch -> discard old-SHA results, go back to R6 with the new SHA, not counted, warn. One todo <-> one branch <-> one PR; another todo targeting the same PR -> refuse `pr-in-use`. Todo cancelled while building -> cancel the deployment, delete the preview, ignore later webhooks, KEEP the draft PR and notify. A newer SHA while the previous deployment of the same PR is still building -> cancel the old deployment first, then create the new one; old results ignored.
- R13 The queue's Coolify adapter has NO method that writes env vars or edits apps (fake server asserts no `PATCH/POST .../envs` and no app mutation during the queue flow). Only the onboarding skill may change app config.
- R14 Status display (substate): `pr-draft -> preview-building -> ai-testing 1/3 -> fixing 1/3 -> reviewing -> pr-ready`; `blocked` always has a reason (`infrastructure`, `test fail 3/3`, `PR closed`, `coolify-config`, `auth`). `todo list`, dashboard and notify show it; existing output for non-Coolify todos unchanged. Notify texts to the PO for these new events are in Vietnamese with diacritics, matching the existing notify style (labels: "Đang build preview", "AI đang test (1/3)", "Worker đang sửa (1/3)", "PR sẵn sàng", "Bị chặn: <lý do>"). All code, comments, docs, tests and commit messages are English.

Onboarding skill (new skill under `skills/`, agent-side, uses Coolify MCP or API)
- R15 Reads a repo (Dockerfile/compose, port, required env, health path, base path, login mechanism, multi-tenant-by-host, `.gitmodules`) and prints a DRY-RUN plan; only after explicit human confirmation it creates project/app, enables PR previews, configures the webhook notification, and writes the `coolify:` block. Re-running never duplicates resources; a mid-way failure lists created resources and does not write `projects.yaml`; no secret is ever written to `projects.yaml`.
- R15b The skill must cover: external dependency inventory (each service classified as build-for-test / stub-or-disable (default) / keep-original (requires an explicit human decision)); scanning for committed production secrets (warn only, never copy); private submodules (Coolify cannot clone them with the deploy key: plan says "disable submodules" + warning, and a successful test build is required before writing the block); test DB bootstrap as a re-runnable script stored next to the onboarding report (never edit the target repo) with a dry-run listing SQL/target migration version; idempotent test-account seeding with a random password never printed; login URL derived from the host (e.g. Next.js/next-auth: `AUTH_TRUST_HOST=true` and no `NEXTAUTH_URL`); `tenantHostPrefix` must be a valid DNS label equal to the test tenant code; measure the first build and set `previewTimeoutMin` ≈ 1.5x; a smoke test (preview built, health 2xx, test login works) is the exit condition; notify the owning project bot before enabling; an offboarding procedure (remove block, delete app/previews, keep DB data unless a human confirms). Projects with no UI (API-only) and docker-compose/monorepo apps are refused with a clear reason (out of scope for now).
- R15c In this task the onboarding skill is verified only by dry-run snapshot tests against a sample repo fixture.

Docs
- R16 README / DESIGN / docs describe the `coolify:` block, the substate and labels, the webhook route, the tester contract (verdict format, prefix rule, evidence rule), onboarding/offboarding, and `--help` is updated.

## Done means
1. `npm run build` and `npm test` are green, both run in the FOREGROUND.
2. Unit tests: webhook route (right token / wrong token 404 / >64 KB / wrong content-type / broken JSON / GET-HEAD -> 4xx without stack trace / no login needed), event -> todo matching, the substate machine (pass, fail ≤3 rounds then blocked, infra failure blocks immediately, fallback poll, timeout semantics of R7 including "finished early + long slot wait -> no timeout", stale SHA ignored, deployment failed midway -> blocked at once).
3. Backward compatibility: `projects.yaml` / `todos.yaml` without Coolify run unchanged (snapshot of the old flow), and old `todos.yaml` files load.
4. End-to-end with a FAKE Coolify HTTP server (real HTTP, mock API + optional webhook): one todo goes pass -> PR ready; one todo fails 3 rounds -> blocked; no webhook at all still reaches a verdict via polling; `gh` is stubbed.
5. Secret test: fake tokens/passwords never appear in yaml, logs, argv, notify, tester prompt.
6. Dashboard: "Coolify connection" saves a 0600 file, masks the token, the API never returns it.
7. Race tests: success for SHA A -> push SHA B -> repeated success for A => no test, no state change; the fake server returns a wrong `commit` in one scenario and the test must fail if the SHA check is removed.
8. Webhook before the todo has PR/SHA -> buffered + replayed; 5 duplicate deliveries of one `deployment_uuid` -> processed once; unknown `application_uuid` ignored + logged; `todo run` + 50 concurrent webhooks -> no lost event, yaml stays valid.
9. PR closed manually -> no test, preview deleted, `blocked · PR closed`. API 500/429 repeated or 401 -> blocked with reason, no infinite retry; push / `gh pr create` / `gh pr ready` errors -> blocked, no hang.
10. Round edges: `maxTestRounds: 1`; pass on round 2 -> ready; `defaults.review.enabled=false` -> still `gh pr ready`; review asks for changes after a pass -> retest.
11. Evidence enforcement (R8d), verdict header completeness (R8c -> missing field = inconclusive), prefix rule (R8e), smoke probe failure -> `coolify-config` not counted (R8b).
12. Cleanup allowlist: foreign uuid refused; DELETE twice -> second 404 treated as success; cleanup failure only warns.
13. Adapter never mutates env/app (R13) — asserted by the fake server.
14. Two todos finishing together on the same `testBackend` -> testers run one after the other, never overlapping.
15. Onboarding skill dry-run snapshot against a fixture repo (with a private submodule, a base path and a multi-tenant host) produces the expected plan, including refusal for an API-only fixture.
16. Handoff written last at `plans/reports/handoff-ik-25-coolify-preview-ai-test.md` inside the worktree with: summary of the delta, files changed, test counts before/after, evidence of each Done-means item, residual risks, and what IK-26 (live pilot) must configure.

## Out of scope
- Any real Coolify call, the live tms-web/tms-be pilot, seeding real accounts (that is IK-26, done by the PM bot).
- Shared post-merge environment; previews combining two repos in one task.
- Enabling Coolify for any project other than via config; a generic MCP-server management page.
- An MCP SDK in the queue core; auto-merging PRs; publishing the package; version bumps; tags.

## Constraints
- intec-kit is the live dispatch queue of every master bot: opt-in only, no breaking change to `todos.yaml` shape, CLI flags or skills synced elsewhere; new fields are optional.
- Do NOT modify the main checkout `/home/vif/tuan-vu/intec-kit` (work only in the worktree); do not rebuild/overwrite the main checkout's `dist/`; do not restart/stop `intec-web.service`; do not edit `~/.config/intec/todos.yaml`, `projects.yaml` or any file under `~/.config/intec/` by hand; do not run `scripts/install-*`, `intec update` or `intec install` from the worktree; no `npm publish`, no tag, no version bump.
- Do not call the real Coolify instance or real GitHub PR APIs from tests; use the fake server and stubs.
- Branch: rename the queue branch to `feat/ik-25-coolify-preview-ai-test` (`git branch -m`) before the first commit. Conventional Commits in English, atomic commits (e.g. config/adapter, webhook route, substate machine, tester, dashboard, onboarding skill, docs).
- NEVER commit anything under `plans/`; exclude it from `git add` and check `git status` before each commit.
- Long verification commands (`npm run build`, `npm test`) MUST run in the FOREGROUND — background tasks are killed after 1800 s and the run stalls without a handoff.
- No heavy new dependencies; put Coolify behind an adapter interface.
- Do not put plan IDs, phase numbers or audit labels in code, tests or commit messages.
- Commit but do not push and do not open a PR; the PM bot handles push/PR after verifying the handoff.
- No secrets or tokens anywhere in code, tests, fixtures or the handoff (use obvious fakes).

## Stop and ask only if
- A requirement above cannot be met without breaking backward compatibility of `todos.yaml`, CLI flags or the existing review/verify flow.
- The existing review or verify mechanism must change behavior for non-Coolify projects.
- You need a new runtime dependency heavier than a small, well-known package.
