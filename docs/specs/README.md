# Specs

Requirement and design documents for intec-kit features, kept under version control so every revision is reviewable. Each folder is one Jira ticket (board IK on vtxsolution.atlassian.net). Documents are written in Vietnamese for the PO; briefs handed to workers are in English.

Change a spec through a PR to `dev`. When a decision changes, edit the document and note the date and who decided, so the history stays in git.

## IK-25 — Preview environments for AI testing (`ik-25-preview/`)

| File | Status | Content |
|---|---|---|
| [srs-v5.md](ik-25-preview/srs-v5.md) | Current (v5, 2026-12-09). v6 pending PO decisions on the GAP list | Official SRS: scope, requirements, 55 acceptance criteria, traceability, 16 open GAPs |
| [analysis-docker-preview.md](ik-25-preview/analysis-docker-preview.md) | Current | PM analysis for the Docker-based preview (replaces Coolify): requirements R-D*, R-V*, queue Kanban (§17), resource limits without OOM kills (§18, proposed), resource core (§19, decided for IK-28) |
| [spike-coolify.md](ik-25-preview/spike-coolify.md) | Reference | Coolify spike log (2026-12-08) that led to dropping Coolify |
| [analysis-coolify-test-env.md](ik-25-preview/analysis-coolify-test-env-superseded.md) | Superseded by the Docker analysis | First analysis built on Coolify |
| [brief-coolify-superseded.md](ik-25-preview/brief-coolify-superseded.md) | Superseded | Worker brief for the Coolify approach |

The work is split as decided by the PO on 2026-12-09:

- IK-28 (called 25c in the analysis) is done first;
- then IK-25a (preview core and QC tier);
- then IK-25b (dashboard panels).

## IK-28 — Agent lifecycle and RAM capacity (`ik-28-agent-lifecycle-ram/`)

| File | Status | Content |
|---|---|---|
| [brief.md](ik-28-agent-lifecycle-ram/brief.md) | Dispatched 2026-12-09 (todo #123) | Worker brief: stop finished agents, resume the same session on `todo send`, RAM estimator and admission, `/api/capacity`. Pilot flag `runner.stopAfterDone`, off by default |

Requirements and the PO's decisions behind this brief are in §19 of `ik-25-preview/analysis-docker-preview.md`.
