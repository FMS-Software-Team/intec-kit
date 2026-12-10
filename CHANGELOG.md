# Changelog

All notable changes to `intec-kit` are documented in this file.

## Unreleased

### Changed
- **Preview system (`IK-25a`):** replaced Coolify provider with local Docker preview (`git archive <head-sha>` builds via `docker buildx`, Caddy HTTPS reverse proxy with shared `0600` basic auth, `intec-preview.slice` 4-tier capacity model, 13-state lifecycle projection + `preview-journal.jsonl`, target-repo pre-build lint gate, `` ```yaml verify `` contract + `verdict.md` evidence enforcement, `schemaVersion: "1"` HTTP API, CLI `intec preview plan|rotate-auth`, `intec todo show <id> --json`, and `ik-preview-onboarding` skill).

## 0.10.3

- Phase 0 modularization (`src/todos/`, `src/dashboard/`), Biome lint gate, and removal of legacy bot runner helpers (#40).
