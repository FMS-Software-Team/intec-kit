---
name: intec-vibe
description: "Execute a locked intec brief inside its pre-created Orca worktree through to a review-ready PR: follow the brief's Approach, debug or cook, run code and test workers in parallel plus a fresh-context reviewer after both finish, apply conditional test/docs updates, ship the PR (draft when intec preview is enabled), and write a handoff report at plans/reports/handoff-*.md. Use when an intec worker runs /skill:intec-vibe or the user wants an already-locked brief executed in the current worktree. Not for shaping requirements (advise-dispatch), creating worktrees outside intec (ak-worktree), or reviewing an existing PR (ak-review-pr)."
user-invocable: true
argument-hint: "[--official | --beta]"
metadata:
  version: "1.1.0"
---

# Intec Vibe

Execute an **already-locked brief** that `intec todo` handed to a worker in a ready-made Orca
worktree, and carry it to a review-ready PR. The reader of the result is a PO or reviewer: they
need a PR with verification evidence and a short handoff, not questions the worker could have
answered itself. Start from the brief instead of rebuilding the pipeline `ak-vibe` runs.

## When to use

- The worker prompt starts with `/skill:intec-vibe` (or the agent picks this skill inside a
  worktree created by `intec todo`), followed by the unattended note, worker context and brief.
- The user supplies a locked intec brief (Objective / Workspace / Read first / Approach / Done
  means / Out of scope / Constraints / Stop and ask only if) and wants it completed in the
  current worktree.
- Not for: shaping or interviewing requirements (`advise-dispatch`), creating worktrees or
  branches (`ak-worktree`), reviewing an already-open PR (`ak-review-pr`), or fixing work outside
  the brief's scope.

## Input and source of truth

- **The brief in the prompt is authoritative**: `Objective`, `Approach (decided)`, `Done means`,
  `Out of scope`, `Constraints`, `Stop and ask only if`. `Approach (decided)` is the chosen
  solution; implement it as written. Adjust only when a repository constraint forces it, and
  record the reason in the handoff.
- **Worker context** can include a line saying to open the PR as a draft against `<base>` when
  the project enables `preview:`. That line overrides the default base convention.
- **Repository conventions**: read `CLAUDE.md`/`AGENTS.md` and the files named in `Read first`
  before editing. If the worktree already has a plan (`plans/.../plan.md`), use it; otherwise
  the locked brief is the plan.

## Backbone constraints

- Work in the worktree and branch intec created. Do not create another worktree or branch, and do
  not `git checkout` to a different one. If the current branch is the brief's base branch, stop
  and report instead of committing there.
- Unattended run: make the safest reasonable decision, record the assumption in the handoff, and
  do not ask mid-run. Stop only when the brief's `Stop and ask only if` triggers, required
  access or information cannot be derived, or the next action is destructive or irreversible.
  When stopping, end the turn with one self-contained question and concrete options that the
  reader can answer through `intec todo reply`.
- Do not create GitHub issues or labels, do not interview anyone, and do not invoke interactive
  question skills. Do not merge, auto-merge, push directly to `main`/`master`/`dev`/`beta`/
  `develop`, or wait for CI and merge. End at an open PR.
- Cover every item in the brief's `Done means` and scope; do nothing in `Out of scope`. Never
  stage or commit secrets, `.env` files, or reports under `plans/` unless the brief explicitly
  requires it; stage explicit paths only.
- Child skills (`ak-cook`, `ak-debug`, ...) are not slash commands inside a pi session. Load
  their instructions by reading `SKILL.md` under the pi skills root in use
  (`~/.pi/agent/skills/<name>/SKILL.md` or `<repo>/.pi/skills/<name>/SKILL.md`), then follow them
  in autonomous mode. If the skill is absent, do the work directly from this file and the repo
  conventions. Do not enable `--advice`/`--ultra` unless the brief asks for them.
- When the runtime exposes a subagent facility, use it for the roles below. When it does not,
  perform the same roles sequentially yourself, keep the same ownership and test rules, and
  record the fallback in the handoff.

## Pipeline

1. **Normalize the input**
   - Extract the brief, preview/draft line (`previewBase`), base/PR conventions and verification
     commands from `CLAUDE.md`/`AGENTS.md`/the brief. Confirm the current branch and a clean
     worktree before editing.
   - Route: **bugfix** when the brief describes an error, regression, failing test, incident or
     repair; everything else is a **feature**. Look for an existing plan in the worktree or at a
     path the brief names before creating a new one.
2. **Investigate before editing (conditional)**
   - Bugfix: load `ak-debug` and prove the root cause with evidence before changing code; carry
     the conclusion into the fix.
   - The brief names a specific technology, library, API or SDK whose current behavior is
     unclear: load `ak-research` and fold the relevant findings into the implementation.
   - Unfamiliar codebase or a change spanning many files: use the pi-subagents `scout` role
     before editing; skip it for a small change whose files are already known.
   - Decide whether a plan phase is needed (multiple modules, public contract/schema). When it
     is, follow `ak-plan --tdd --auto` from the brief; a small brief with a clear `Approach` goes
     straight to step 3.
3. **Execute test and code in parallel**
   - Once scope, files and the inter-part contract are settled, spawn **two `worker` subagents at
     the same time** (two parallel jobs that do not wait on each other):
     - **Code worker**: implement from the brief/plan (feature via `ak-cook --tdd --auto`;
       bugfix via `ak-fix --auto` from the proven root cause), keeping the skeleton, signatures
       and exports the controller locked.
     - **Test worker**: write tests from the brief's `Done means`/acceptance criteria before the
       code exists. A test must fail against the old code or a plausible bug, assert
       consumer-observable behavior, and not be pass-only or tautological. Write tests against
       the contract, independent of implementation details.
   - Split file ownership: the code worker owns source files, the test worker owns test files.
     If one file needs both code and test edits, the controller names a single owner for it and
     the other side sends requests through the controller. Shared files (schema, exports,
     config, lockfile) belong to the controller and are edited before fan-out so the workers do
     not collide.
   - After both return, the controller validates, stages and commits the whole worktree; merges
     the tests with the code, runs the affected suite, and fixes only contract drift. If the
     test is right and the code is wrong, tell the code worker to fix it; never loosen the test
     to force green. Compare every `Done means` item against an observable command, test or
     artifact, and keep the repository's language, comment, lint, test and docs rules.
   - Move to step 4 only when **both** workers finished, or one stopped with a recorded reason.
4. **Review after both finish**
   - Spawn a fresh-context `reviewer` subagent that sees only the diff, the brief and `Done
     means` (not the workers' process). It loads `ak-code-review --pending` when available,
     checks every `Done means`/acceptance criterion and `Out of scope`, and reports findings as
     Critical / Important / Minor with file:line and rationale. It does not edit files.
   - The controller also reviews the diff, fixes every Critical/Important finding (or hands it
     back to the owning worker), and reruns the affected checks; Minor findings go into the
     handoff if left unfixed.
   - Assess whether the test worker covered the changed behavior, boundaries and failure modes;
     load `ak-test create|audit|optimize` when observable behavior changed and existing tests do
     not cover it. Every test must fail against a plausible bug; no pass-only tests or
     tautologies.
   - Update repository docs under repo conventions when a public contract, configuration or
     usage changes. Docs in another repository are only noted in the handoff, never edited.
     `--official` may let `/ak-ship` update docs; `--beta` updates them directly per repo
     convention when needed.
5. **Ship the PR**
   - Commit with the repository's Conventional Commits style (several atomic commits are fine),
     ensure no source change is left uncommitted (`git status --porcelain` shows only untracked
     `plans/` files if the repo allows them), then push the current branch
     (`git push -u origin HEAD`; never force-push a shared branch).
   - **With `previewBase`**: open or update a **draft** PR against exactly that base with
     `gh pr create --draft --base <previewBase>` (reuse an open PR for the branch; re-draft a
     ready one). Leave the ready state to intec, which flips it after preview passes.
   - **Without `previewBase`**: use the `/ak-ship` flow in `beta` or `official` mode per the
     repo/base convention (`--official`/`--beta` on the invocation wins; default `beta` when
     unclear). Skip every merge/CI-convergence step: no `--merge`, `--ship` or `--both`.
   - Keep the PR body short: Outcome, main changes, Done means with verification, impact and
     assumptions, and any remaining reviewer action.
6. **Handoff and report**
   - Write `plans/reports/handoff-<slug>.md` in the worktree (do not commit unless the brief
     requires it): change summary, edited files, commits/branch, PR URL, a `Done means` table
     with per-item evidence, test/check results, assumptions, unmet items with reasons, and open
     risks/questions.
   - End the turn with a short report in the same order: result, PR link, missing Done means if
     any, verification evidence, assumptions. Never claim a check passed when it did not run.

## Done when

- Every `Done means` item is proven by an observable command, test or file, or is listed as
  unmet with the verbatim error; the worker does not claim completion without evidence.
- The worktree has no uncommitted source changes (untracked `plans/` is allowed when the repo
  allows it), the branch is pushed, and the PR is open against the correct base in the correct
  draft/ready state for `previewBase` or the repo convention — or the blocker is quoted verbatim.
- `plans/reports/handoff-<slug>.md` exists in the worktree, and the final report includes the
  result, PR, evidence, assumptions and unresolved questions.