---
name: fms:git
description: FMS git conventions — commit message (cm), commit+push (cp), and pull request (pr) workflow. Enforces English-only commits/PRs, conventional-commit format with Jira ticket prefix, GitNexus pre-commit checks, and the squash-merge PR pattern used by this repo. Invoke when the user asks to commit, push, create a PR, write a commit message, cherry-pick, or asks about FMS git conventions.
---

# FMS Git Conventions

Standard rules for commit (cm), commit+push (cp) and pull request (pr) in the FMS project — extracted from git history and `CLAUDE.md`.

## Supreme rule — ENGLISH ONLY

> **Commits & PRs — ENGLISH ONLY.** Every commit message, PR title and PR body MUST be written in English using Conventional Commits. **NO Vietnamese** (with or without diacritics) in commits/PRs.

This is the only exception to the "tiếng Việt có dấu" rule in `CLAUDE.md` — the Vietnamese rule applies only to runtime text/comments/UI, **not** to git artifacts. This rule overrides any general guidance about Vietnamese.

- ✅ `fix(op): exclude confirmed orders from revenue order-type breakdown`
- ❌ `fix(op): tạm loại trừ đơn chốt khỏi phân loại doanh thu` (Vietnamese — wrong, even though it appeared in old history)
- ✅ Body: `Exclude confirmed orders from orderType mapping to avoid double-counting revenue`

## 1. Commit Message (cm)

### Format

```
<type>(<scope>): <subject>

<body bullets — optional, English>

<footer — optional: Relates-to>
```

### type — Conventional Commits

| type | Use when |
|------|----------|
| `feat` | Add/change new behavior, new API, new endpoint |
| `fix` | Fix a bug, wrong business logic |
| `refactor` | Restructure, NO behavior change (e.g. split main.go into infra/delivery) |
| `perf` | Performance optimization (e.g. CTE → LATERAL JOIN fix OOM) |
| `docs` | Documentation, swagger, CLAUDE.md |
| `chore` | Makefile, .gitignore, tooling, rename MCP server |
| `hotfix` | Urgent fix on prod (rare, prefer `fix`) |
| `test` | Add/fix tests |
| `build` | Dockerfile, CI config |
| `ci` | CircleCI pipeline |

### scope — service/feature name (in parentheses)

Dominant pattern in the repo: scope = service abbreviation or feature name.

| scope | Meaning | Real repo example |
|-------|---------|----------------------|
| `op` | operation service (preferred, short) | `feat(op): add totalMovementQty to stock summary` |
| `operation` | operation service (long, less common) | `feat(operation): integrate Sentry SDK` |
| `stock` | stock feature | `perf(stock): replace CTE with LATERAL JOIN` |
| `revenue` | revenue feature | `feat(revenue): add confirmed order totals` |
| `audit` | audit feature | — |

**Scope selection rule:** prefer `(op)` for the operation service. If the change touches a specific package (`stock`, `revenue`, `purchase`), use that feature name as scope so the diff is easy to locate.

### Ticket prefix (Jira) — IMPORTANT

Most commits are tied to Jira work. Place the ticket ID **right before** the type:

```
FMS-2992 fix(op): calculate sale order revenue by order request date
FMS-2987 feat(op): exclude sale orders taking goods from closed orders
IFMS-53 fix(op): align brand-level stock report with business logic
```

- Format: `<TICKET-ID> <type>(<scope>): <subject>`
- Ticket ID usually: `FMS-XXXX` (4 digits) or `IFMS-XX` / `FMS-2937` (per branch).
- If there is NO ticket, leave it blank — DO NOT fabricate a ticket number.

### subject — rules

- English, imperative mood: `add`, `fix`, `exclude`, `calculate`
- Usually 50–72 chars, no trailing `.`
- Lowercase first word (after scope): `fix(op): add ...` not `Add ...`
- Describe the **changed behavior**, do not list files

### body — optional, English

Use `-` bullets to list important logic changes (explain *why*, don't restate code). Real pattern:

```
fix(op): align brand-level stock report with business logic

- Add opening qty/value from OnHandAfter of the latest ProductTracking
  record before `from`, aggregated per warehouse per product.
- Switch price source from ProductPriceHistory to sale orders.
- Closing = Opening + Import − Export (both qty and value).
```

### footer — optional

- `Relates-to: FMS-2992` — when the commit has no ticket prefix but is related.
- **DO NOT add `Co-Authored-By: Claude`** to the commit message (see §Claude trailer).

### Claude trailer — DO NOT add

The user of this repo **does not want** the Claude trailer in git artifacts. Therefore:

- **Commit message**: DO NOT end with `Co-Authored-By: Claude <noreply@anthropic.com>`. Do not add any trailer related to Claude/AI authorship.
- **PR body**: DO NOT add the line `🤖 Generated with [Claude Code](...)`.

This overrides the general harness guidance about co-author trailers — applies to every commit/PR in the FMS repo.

## 2. Commit + Push (cp)

### Workflow — GitNexus checks BEFORE commit (MANDATORY)

`CLAUDE.md` requires running impact/detect_changes before editing code and before committing. For cp:

1. **Before editing a symbol**: `gitnexus_impact({target, direction:"upstream"})` — report blast radius; warn the user if HIGH/CRITICAL.
2. **Before committing**: `gitnexus_detect_changes({scope:"staged"})` — confirm the diff matches the expected scope, no leakage to other symbols.

If GitNexus MCP is not in the session (e.g. headless run), skip this step but warn the user.

### cp steps

```bash
# 1. Stage precisely — NO blind `git add -A`
git add <specific-files>

# 2. Check the diff
git diff --cached

# 3. Commit per §1 format (ticket prefix if any, English, NO Claude trailer)
git commit -m "<type>(<scope>): <subject>" -m "<body>"

# 4. Ensure a branch before push (never commit straight to master)
git rev-parse --abbrev-ref HEAD   # if = master → create a branch first

# 5. Push the branch
git push -u origin <branch-name>
```

### Hard branch rule

- **NEVER commit directly to `master`.** If on master, create a branch first.
- Branch name: prefer Jira + descriptive slug (see §branch naming).

### config.yaml — NEVER commit

`config.yaml` is tracked in git **with live credentials**. When doing cp:
- Check `git status` — if `config.yaml` changed, **DO NOT stage** credential changes.
- Prefer env vars. If you must edit config to run locally, revert before committing or leave it unstaged in the working tree.
- Same for `.env` (already in .gitignore, but still be careful).

## 3. Pull Request (pr)

### Repo merge convention

The repo uses **squash-merge** → the final commit on master becomes `<PR title> (#NN)`. Therefore:

- **PR title = clean conventional commit, KEEP the ticket prefix.** The PR title becomes the subject of the squash commit on master, so the ticket must be kept so master can trace back to Jira.
- Format: `<TICKET-ID> <type>(<scope>): <subject>` — same format as the commit on the branch.

| Commit on branch | PR title (keep prefix) |
|--------------------|--------------------|
| `FMS-2992 fix(op): calculate sale order revenue...` | `FMS-2992 fix(op): calculate sale order revenue by order request date and warehouse type` |
| `IFMS-53 fix(op): align brand-level stock report...` | `IFMS-53 fix(op): align brand-level stock report with business logic` |
| `feat(FMS-2922): implement brand stock summary...` | `FMS-2922 feat(op): implement brand stock summary API with POST body and searchText` |

> Evidence: merged commit `IFMS-53 fix(op): align brand-level stock report with business logic (#47)` on master — ticket `IFMS-53` was kept through squash because PR #47 title already had the prefix.

### PR body — English

Describe the change scope (main packages/files), bullet the reasons, and the impact. Pattern:

```
## What
- <new behavior/endpoint>

## Why
- <business reason, ticket ref>

## Scope
- <main files/packages touched>
```

If the commit body is already detailed, reuse it. Body in English, NO Vietnamese. **DO NOT** add the line `🤖 Generated with [Claude Code]`.

### Create PR — use `gh`

```bash
# After pushing the branch (cp):
gh pr create --title "<TICKET-ID> <type>(<scope>): <subject>" --body "$(cat <<'EOF'
## What
- ...

## Why
- ...

EOF
)"
```

Or if there are already unpushed commits, use the `/ecc:pr` or `/ecc:prp-pr` skill (auto-discovers template + pushes). **DO NOT squash/merge on your own** — let reviewers approve.

### Branch naming (from history)

| Pattern | Real example |
|---------|-----------|
| `<TICKET>-<descriptive-slug>` | `FMS-2992-app-operation-sales-revenue-be-api-...` |
| `<type>/<slug>` | `refactor/stock-query-optimization`, `feat/sentry-integration-operation` |
| `fix/<slug>` | `fix/fms-2912-db-pool-crash` |

Prefer `<TICKET>-<slug>` for Jira-tracked tasks; `<type>/<slug>` for internal tasks without a ticket.

## 4. Cherry-pick / existing commit (cp extended)

When the user says "cp" they sometimes mean **cherry-pick** a specific commit to another branch:

```bash
git cherry-pick <sha>        # apply that commit to the current branch
git cherry-pick -x <sha>     # add "(cherry picked from commit ...)" — recommended for audit
```

After cherry-pick, if the original commit has Vietnamese → **rewrite the message to English** (`git cherry-pick -e`) to comply with ENGLISH ONLY. Keep the ticket prefix if relevant.

## Quick checklist before cm/cp/pr

- [ ] Message in English? (NO Vietnamese — overrides VN rule)
- [ ] Correct conventional type? (`feat`/`fix`/`refactor`/`perf`/`docs`/`chore`)
- [ ] Correct scope? (`op`, `stock`, `revenue`...)
- [ ] Ticket prefix before type if there is a Jira ticket?
- [ ] `gitnexus_detect_changes` ran and matches scope?
- [ ] Did not stage `config.yaml` credentials / no `.env`?
- [ ] Not on `master` when committing?
- [ ] PR title kept the ticket prefix (format `<TICKET> <type>(<scope>): <subject>`)?
- [ ] NO `Co-Authored-By: Claude` trailer / `Generated with Claude` line in commit or PR?

## References

- `CLAUDE.md` → "Commits & PRs — ENGLISH ONLY", "Security" (config.yaml)
- `CLAUDE.md` GitNexus → "MUST run `gitnexus_detect_changes()` before committing"
- History: `git log --oneline -n 50` to compare format