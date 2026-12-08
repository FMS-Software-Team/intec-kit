---
name: ik-coolify-onboarding
description: "Onboard one repository to Coolify PR previews for the intec queue: read the repo, print a dry-run plan, then only after explicit human confirmation create the Coolify project/app, enable PR previews, configure the webhook, seed the test account, bootstrap the test DB, measure the first build and write the coolify block. Use when the user says onboard a project to Coolify previews, enable AI test before PR ready, add a coolify block, cấu hình preview Coolify cho repo, or bật test preview cho dự án. Không dùng cho: pilot ops on a live instance (that is a human/PM task), L1 verify commands (intec todo verify), or projects without a UI."
---

# ik-coolify-onboarding — enable Coolify PR previews for one repo

The queue builds a preview per task only for a project whose entry in
`~/.config/intec/projects.yaml` carries a `coolify:` block. This skill produces that block
safely. It is agent-side: the queue core never creates or edits a Coolify application.

## Hard rules

- Dry-run first. Never create, change or delete anything on Coolify before the human confirms the
  printed plan in this conversation.
- Never print, copy or commit a secret. Read values only through a file or a connected MCP tool, and
  report `[redacted]` when you must mention one.
- Never write a secret into `projects.yaml`. The test account lives only in the file named by
  `coolify.testAccountFile` (mode 0600).
- Never edit the target repository to make onboarding pass: bootstrap scripts and reports live in
  `plans/reports/` of the *intec* worktree, not in the app repo.
- Do not call the real Coolify instance from a test. This skill is verified by dry-run snapshots.

## Step 1 — read the repo and print the dry-run plan

```bash
node dist/cli.js coolify plan <repo-path> [--tenant <label>] [--preview-domain <domain>] [--https-port 9443]
```

`<repo-path>` is the main checkout of the app (not a task worktree). The command performs no writes.

The plan contains, and you must walk the human through all of it:

1. **Repo facts** — UI framework, port, base path, health path, login endpoint, whether tenants are
   derived from the first hostname label, Dockerfile, `.env` names (names only), build command.
2. **External dependency inventory** — every compose service and every URL/key variable is listed
   with a classification. Default is `stub-or-disable`. `keep-original` requires an explicit human
   decision, because it points the preview at a shared instance. `build-for-test` starts the service
   inside the preview. Ask for a decision per item; never choose `keep-original` yourself.
3. **Secret warnings** — committed `.env`, keys or live-token patterns. Warn only, never copy, never
   put the value in the report or in `projects.yaml`.
4. **Private submodules** — if `.gitmodules` exists, the plan says "disable submodules" and warns
   that Coolify cannot clone a private submodule with the deploy key. A successful test build with
   submodules disabled is required before writing the block.
5. **Test DB bootstrap** — a re-runnable script path next to the onboarding report, with a dry-run
   that lists the SQL and the target migration version (`prisma/migrations` when present).
6. **Test account seeding** — idempotent upsert with a random password that is never printed; only
   the account file receives it.
7. **Build measurement** — the first preview build is measured, then `previewTimeoutMin` is set to
   about 1.5x that duration (never below 10 minutes).
8. **Exit condition** — preview built for a draft PR at the head SHA, health path 2xx over HTTPS,
   test login works, one page after login is 200.

## Step 2 — stop at refusals

The planner refuses, and so must you:

- **API-only project** (no UI framework, no pages): out of scope until a UI exists.
- **docker-compose with more than one service**: multi-service previews are out of scope for now.
- **monorepo with more than one app**: per-app preview isolation is out of scope for now.
- **invalid tenant label**: `tenantHostPrefix` must be a valid DNS label (lowercase letters, digits,
  `-`) and equal the test tenant code the app derives from the first hostname label.

Refuse with the reason from the plan. Do not force a block onto the project.

## Step 3 — apply, only after explicit confirmation

Confirm once, in this conversation, with the human for: project name, app name, preview host
template, tenant code, dependency classifications, `forbiddenAreas`, and the option to roll back.

Then, through Coolify MCP or the REST API (`/api/v1`, Bearer token from the connected tool):

1. Create the project, then the application from the repo (Dockerfile, port, base path).
2. Enable PR previews with the host template from the plan
   (`<tenant>.pr{{pr_id}}.<preview-domain>`). Previews are LAN-only; GitHub never calls Coolify.
3. Configure the webhook notification to `https://<intec-public-host>/hooks/coolify/<token>`.
   The token is the one saved in **Settings → Coolify connection**; ask the human to paste it into
   Coolify's UI rather than echoing it.
4. Set the environment variables the test build needs (`stub-or-disable` dependencies must not point
   at production). For a Next.js/next-auth app set `AUTH_TRUST_HOST=true` and do **not** set
   `NEXTAUTH_URL`, so the login URL follows the request host.
5. Run `seed-test-account.sh` (dry-run first) and write the file named by `testAccountFile` with
   mode 0600.
6. Run `bootstrap-test-db.sh --dry-run`, show the listed SQL and migration, then run it for real.
7. Open a throwaway draft PR and let it build. Measure the build, set `previewTimeoutMin`, and run
   the smoke test. Only a green smoke test ends the onboarding.
8. Notify the owning project bot before enabling.
9. Write the `coolify:` block into the project entry in `projects.yaml` (no secrets inside):

```yaml
coolify:
  appUuid: <app-uuid>
  maxTestRounds: 3
  previewTimeoutMin: <about 1.5x the measured build, >= 10>
  fallbackPollMin: 5
  previewHostTemplate: intectest.pr{{pr_id}}.<preview-domain>
  httpsPort: 9443
  basePath: /<base>
  healthPath: /<base>
  loginPath: /<login-endpoint>
  testAccountFile: ~/.config/intec/test-accounts/<app>.json
  testBackend: <tenant-code>
  forbiddenAreas:
    - real payment provider
  base: main
```

10. Run `intec todo list` and confirm the project parses; the next `intec todo run` drives the flow.

A mid-way failure must list every resource already created and must **not** write `projects.yaml`.
Re-running must reuse those resources instead of duplicating them.

## Offboarding

1. Remove the `coolify:` block from the project entry.
2. Delete the Coolify application and its previews.
3. Keep the test database data unless a human explicitly confirms dropping it.

## What the queue expects from the app

- A brief with a numbered `## Acceptance criteria` section; without it the todo is blocked before
  testing.
- The test account can log in through the preview host, and the app derives its tenant from the first
  hostname label.
- A health path that answers 2xx under the base path (a root `/` that returns 404 is fine when the
  app is served under `/base`).
