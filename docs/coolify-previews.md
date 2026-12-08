# Coolify previews and the AI tester

This document describes the opt-in flow where the queue pushes a task branch, opens a draft PR,
builds a Coolify preview for that exact head SHA, tests it with an AI tester, loops the worker on
failures, then runs the existing review and marks the PR ready. A project without a `coolify:` block
keeps the old flow byte for byte.

## Opt-in: the `coolify:` block

Add the block to a project entry in `~/.config/intec/projects.yaml`:

```yaml
sessions:
  - name: tms-web
    cwd: ~/work/tms-web
    role: dev
    coolify:
      appUuid: app-210
      maxTestRounds: 3
      previewTimeoutMin: 40
      fallbackPollMin: 5
      previewHostTemplate: intectest.pr{{pr_id}}.192.168.1.75.sslip.io
      httpsPort: 9443
      basePath: /tms
      healthPath: /tms
      loginPath: /api/auth/callback/credentials
      testAccountFile: ~/.config/intec/test-accounts/tms-web.json
      testBackend: tms
      forbiddenAreas:
        - real payment provider
      base: main
```

| Field | Default | Meaning |
| --- | --- | --- |
| `appUuid` | required | Coolify application the previews belong to |
| `maxTestRounds` | `3` | Tester runs allowed; a FAIL on the last one blocks |
| `previewTimeoutMin` | `40` | Ceiling of one preview build (single definition) |
| `fallbackPollMin` | `5` | How often a pass polls the deployment without a webhook |
| `basePath` | `''` | Path the app is served under (`/tms`); `''` means root |
| `healthPath` | `basePath` or `/` | Path the preview must answer 2xx on |
| `httpsPort` | `443` | HTTPS port behind Traefik (dropped from the URL when 443) |
| `previewHostTemplate` | — | Host template with `{{pr_id}}`; `{{domain}}` is also substituted |
| `tenantHostPrefix` | — | Tenant code / first hostname label; must be a DNS label |
| `testAccountFile` | required | JSON `{username,password}` (mode 0600); the only place credentials live |
| `testBackend` | required | Slot key: one tester at a time per backend |
| `forbiddenAreas` | `[]` | Areas the tester must not modify; an AC touching one is BLOCKED |
| `loginPath` | — | Optional form-login endpoint for the smoke probe |
| `base` | `main` | Base branch the draft PR targets |

Either `previewHostTemplate` or `tenantHostPrefix` is required so a preview URL can be built. A
malformed block is a registry error, never silently ignored. A missing or unreadable connection
blocks the todo at `work-done` with reason `coolify-config`.

## Connection and webhook

`~/.config/intec/coolify.json` (mode 0600) holds `url`, `apiToken`, `webhookToken` and an optional
`tokenExpiresAt`. The dashboard's **Settings → Coolify connection** edits it and shows both tokens
masked (`••••1234`); no API response ever contains a token, and "Test connection" only reports the
instance version. Changing the webhook token invalidates the old URL immediately.

`POST /hooks/coolify/<token>` is the only route that skips login:

- constant-time token comparison; a wrong token, or no token configured, answers `404`;
- `Content-Type: application/json` only (`415` otherwise), body capped at 64 KB (`413`), per-IP
  rate limit (`429`), broken JSON or an unusable payload answers `400`, `GET`/`HEAD` answer `405`;
- an event for an `application_uuid` that no project owns is logged and ignored;
- the handler never writes `todos.yaml`; it appends to `~/.config/intec/coolify-events.json`
  (bounded, deduplicated by `deployment_uuid + status`) and wakes the queue pass.

Polling is the primary path: the webhook only makes the next poll immediate. Events that arrive
before the todo has a PR/SHA stay buffered and are consumed once the deployment they name belongs to
the todo.

## Substate

The flow is an optional `preview` block on the todo, not a new top-level state. The todo keeps
`work-done` while the queue drives it and becomes `done` when the PR is ready.

```text
pr-draft -> preview-building -> ai-testing 1/3 -> fixing 1/3 -> reviewing -> pr-ready
```

| Label | Meaning |
| --- | --- |
| `pr-draft` | Pushing the branch and opening the draft PR |
| `preview-building` | Coolify is building the preview for the current SHA |
| `ai-testing N/M` | A tester run is in flight |
| `fixing N/M` | The worker is fixing a FAIL |
| `reviewing` | The existing two-session review is running |
| `pr-ready` | `gh pr ready` ran; the PR awaits the PO |

A blocked preview always names a reason: `infrastructure`, `test fail N/M`, `PR closed`,
`coolify-config`, `auth` or `pr-in-use`. Notify texts (Vietnamese, matching the queue style) are
"Đang build preview", "AI đang test (N/M)", "Worker đang sửa (N/M)", "PR sẵn sàng" and
"Bị chặn: <lý do>".

## Queue flow and failure policy

1. At `work-done`, a project with `verify:` runs it first. The preview flow only starts once verify
   has passed.
2. The queue pushes the branch (`git push -u origin <branch>`), reuses an open PR for the branch or
   creates a draft one (`gh pr create --draft`), records the PR number and head SHA, then calls
   `POST /api/v1/applications/{appUuid}/previews` with `{pull_request_id, git_type: "github", commit}`.
3. Poll `GET /api/v1/deployments/{uuid}`. A result is used only when the application, the PR and the
   `commit` all match the todo's current SHA; anything else is ignored.
4. `finished` + health 2xx + a green smoke probe starts one tester (one at a time per
   `testBackend`). `failed`, an unhealthy preview, a timeout or a lost tester blocks with
   `infrastructure` and notifies immediately.
5. A FAIL sends findings and evidence paths to the worker, the worker commits, the queue pushes the
   new SHA and rebuilds. After `maxTestRounds` tester runs, a FAIL blocks as `test fail N/N`.
6. PASS hands the todo to the existing review (`defaults.review.enabled` still decides). Review
   agreed, or review disabled, runs `gh pr ready` and reports the preview URL. A review that asks
   for changes returns the todo to the fix loop and the next build is retested.
7. Approving (or cancelling) the todo deletes the preview through the API. A PR closed or merged
   outside the flow stops the build, deletes the preview and blocks with `PR closed`; cancelling a
   todo mid-build cancels the deployment and keeps the draft PR.

Clock rules: the build clock starts when the preview POST succeeds for the current SHA, stops when
the deployment reaches `finished`/`failed`, and resets on a new SHA. Waiting for a tester slot is
never counted. The 75% mark of `previewTimeoutMin` logs a warning. `401`/`403` blocks with `auth`,
three consecutive read failures block as `infrastructure`, and a branch whose PR already belongs to
another todo is refused as `pr-in-use`.

Only `DELETE /applications/{appUuid}/previews/{prNumber}` is allowed; the adapter has no method that
writes env vars or edits an application, and 404 on delete counts as already deleted.

## Tester contract

The tester is a fresh agent session in the same worktree (`pi -p`, overridable with
`INTEC_TESTER_COMMAND`), with `QA_BASE_URL`, `QA_USERNAME` and `QA_PASSWORD` in its env. The prompt
names the variables, never their values, the account file path or the Coolify token.

The brief must contain a numbered `## Acceptance criteria` section; without one the todo is blocked
before testing. Test data on the shared database is never reset: every record the tester creates must
carry `ik<todoId>r<round>-`, and it asserts only on records with its own prefix.

`plans/reports/verdict.md` starts with `key: value` header lines (required:
`todo, project, branch, tested_sha, preview_host, deployment_uuid, round, tester_model, test_account,
time, be_sha, be_deployment_uuid, db_schema_version, submodules, tls, env_fingerprint, data_prefix,
db_state, not_tested, overall`) followed by one line per AC:

```
| AC-1 | PASS | steps | evidence/ac1.png | expected | actual |
```

A missing header field makes the run inconclusive. The queue enforces the rest:

- a PASS needs at least one evidence file that exists, is non-empty and was written inside the run
  window; a login AC needs a screenshot;
- the verdict's `tested_sha` must equal the PR head;
- a FAIL based on another round's data prefix, or a redeploy / `db_schema_version` change during the
  run, is inconclusive (not counted, retried once, then blocked as infrastructure);
- a dirty worktree after the run, a missing verdict or a non-zero agent exit is inconclusive;
- a FAIL on the last allowed round blocks as `test fail N/N`.

## Onboarding and offboarding

The `ik-coolify-onboarding` skill (and `intec coolify plan <repo>`) prints a dry-run plan before
anything is created: repo facts, an external dependency inventory (each item is build-for-test,
stub-or-disable by default, or keep-original only after an explicit human decision), warnings about
committed secrets (never copied), private-submodule handling (disable submodules and require a
successful test build), a re-runnable test database bootstrap script and an idempotent test-account
seed whose random password is never printed, the first-build measurement that sets
`previewTimeoutMin ≈ 1.5x`, and the exit condition (preview built, health 2xx, test login works).

API-only projects, docker-compose projects with more than one service and monorepos with more than
one app are refused. Applying happens only after explicit confirmation and writes `projects.yaml`
last, so a mid-way failure lists what exists and never leaves a half-onboarded project. Offboarding:
remove the block, delete the Coolify application and its previews, keep the test database data
unless a human explicitly confirms dropping it.

## Backward compatibility

`preview` is optional, so an old `todos.yaml` loads unchanged, a project without `coolify:` never
enters the flow, and a queue pass on such a project leaves the file untouched. No CLI flag changed;
`intec todo test <id>` is additive.

## Known limitations

- An unhealthy preview right after the build is infrastructure (per D4); the `coolify-config` reason
  is reserved for a failed pre-tester probe (account file, acceptance criteria, login/health probe).
- The login half of the smoke probe runs only when the project declares `loginPath`; without it the
  probe checks health and the login AC is still enforced through the verdict evidence rules.
- The tester model is the project's `review:` model, falling back to the queue defaults.
- A retest after review fixes consumes a tester round like any other tester run.
