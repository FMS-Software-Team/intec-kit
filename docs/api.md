# `intec web` HTTP API Reference

This document defines the HTTP API exposed by `intec web` (default `http://127.0.0.1:4317`) for the Dashboard Web UI, CLI parity (`intec todo show <id> --json`), and external consumer agents.

---

## 1. General Contract

### Versioning & Compatibility

- All JSON snapshots and preview/queue/capacity responses include `schemaVersion` at the root of a **flat JSON object** (no wrapping `data` envelope so existing clients reading `/api/state` and `/api/events` SSE frames remain unbroken).
- **Additive-only compatibility:** Within one `schemaVersion`, endpoints only **add** new fields. Existing field names, JSON types, and semantics are never renamed, retyped, or removed; a removal bumps the version.
- **Current versions:** the dashboard snapshot (`GET /api/state`, SSE `message` frames, `?view=todos`, `GET /?format=json`) is `"2"` because the two-session review was removed: todos no longer carry `review`, `reviewRun` or `reviewer`, and settings no longer carry `defaults.review` (see `SNAPSHOT_SCHEMA_VERSION` in [src/dashboard/snapshot.ts](../src/dashboard/snapshot.ts)). Preview, queue and capacity responses stay at `"1"`; the todo detail (`GET /api/todos/:id`, `intec todo show <id> --json`) stays at `"1"` too, so it keeps `counters.review` as a **deprecated** field that is always `0` and never stored.

### Authentication & Authorization

- **Single shared session:** `intec web` uses a single per-machine password (`src/dashboard/auth.ts`) with a cookie-backed session (`POST /api/login`). There is **no RBAC / no per-user roles**.
- **Unauthenticated requests:** Every API and Markdown endpoint (except static assets and `/api/login` / `/api/health`) returns **`401 Unauthorized`** when the session cookie is missing or invalid.
- **Audit `actor`:** Queue/preview mutations accept or record `actor` (`queue | cli | dashboard | bot:<name>`) in `preview-journal.jsonl` strictly for auditing, never for permission gating.
- **Secret isolation:** Endpoints never return basic auth passwords in `/api/state`, `/api/todos`, `/api/todos/:id`, `/api/events`, or `.md` views. Only authenticated `POST /api/todos/:id/preview-access` reads the `0600` credential file on explicit user click.

### Standard Error Shape

New preview, queue, and capacity endpoints return a structured error object:

```json
{
  "schemaVersion": "1",
  "ok": false,
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "Cannot transition todo #116 from queued to ready",
    "details": {
      "todoId": 116,
      "from": "queued",
      "to": "ready"
    }
  }
}
```

Supported error `code` values and HTTP status mapping:

| Error `code` | HTTP Status | Typical cause |
| --- | --- | --- |
| `BAD_REQUEST` | `400` | Invalid JSON body, invalid numeric `:id`/`round`, path traversal attempt (`../`) |
| `UNAUTHORIZED` | `401` | Missing or expired Dashboard session cookie |
| `NOT_FOUND` | `404` | Unknown todo id, missing preview log for requested round, unmatched authenticated `GET /api/*` or `/api` path |
| `INVALID_TRANSITION` | `409` / `400` | Disallowed lifecycle state transition |
| `CONFLICT` | `409` | Digest mismatch (`x-intec-image-digest`), concurrent lock conflict |
| `INTERNAL_ERROR` | `500` | Unexpected I/O or runtime failure |

*(Legacy action routes `/api/todos/:id/approve`, `/cancel`, `/retry`, `/send` preserve `{ "ok": false, "error": "<string>" }` for backward compatibility.)*

Unmatched authenticated `GET /api/*` (and exact `/api`) paths return this structured `404 NOT_FOUND` error instead of the SPA `index.html` or a plain-text 404. Unauthenticated requests behave as described under Authentication & Authorization above, and non-GET unmatched paths keep their existing responses.

---

## 2. Read Endpoints

### `GET /api/state`

Full dashboard snapshot (also emitted as the opening `message` frame on `GET /api/events` SSE). Retains all 7 legacy fields and adds `schemaVersion: "2"` at root:

```json
{
  "schemaVersion": "2",
  "generatedAt": "2026-12-10T07:00:00.000Z",
  "settings": {
    "maxParallel": 2,
    "defaults": { "agent": "pi", "model": "litellm/opencode_go/deepseek-v4.1-flash", "effort": "high", "skill": "ak-vibe --beta" },
    "timer": { "intervalSeconds": 90, "window": null },
    "runner": "pi",
    "allowedRunners": ["pi"]
  },
  "projects": [],
  "suggestions": [],
  "todos": [],
  "brokenRuns": [],
  "errors": {}
}
```

Query modifiers:
- `?fields=generatedAt,todos` — returns only requested fields (`generatedAt`, `settings`, `projects`, `suggestions`, `todos`, `brokenRuns`, `errors`, `runner`). Unknown field names return `400`.
- `?view=todos` — returns `{ schemaVersion, generatedAt, todos }` with slim items (`id`, `name`, `projects`, `state`, `attention`, `notify`, `updatedAt`). Takes precedence over `fields=`.

---

### `GET /api/queue`

Returns queue pause state, slot utilization, and ordered waiting items:

```json
{
  "schemaVersion": "1",
  "generatedAt": "2026-12-10T07:00:00.000Z",
  "paused": {
    "global": false,
    "projects": []
  },
  "slots": {
    "workerUsed": 1,
    "workerTotal": 2,
    "previewBuildUsed": 1,
    "previewBuildTotal": 1,
    "runningPreviewsUsed": 1,
    "maxRunningPreviews": 3,
    "cpuBudgetUsed": 2,
    "cpuBudgetTotal": 3
  },
  "queue": [
    {
      "id": 117,
      "position": 1,
      "waitingSince": "2026-12-10T06:55:00.000Z",
      "waitType": "build-slot",
      "priority": 10,
      "etaSec": 1320
    }
  ]
}
```

- `waitType`: `"worker-slot" | "build-slot" | "tester-slot" | "backend-after"`.
- `etaSec`: p50 (median) duration in seconds of the last 20 successful builds for that project, or `null` when fewer than 5 samples exist (displayed as `—` in UI).

---

### `GET /api/todos`

Returns flat summary items projected for Kanban cards, CLI triage, and consumer agents:

```json
{
  "schemaVersion": "1",
  "generatedAt": "2026-12-10T07:00:00.000Z",
  "items": [
    {
      "id": 116,
      "title": "IK-25 Docker preview",
      "project": "demo-web",
      "agent": "pi",
      "model": "litellm/opencode_go/deepseek-v4.1-flash",
      "lifecycleState": "ready",
      "kanbanColumn": "Ready",
      "round": 1,
      "maxTestRounds": 3,
      "previewUrl": "https://demotest.t116.preview.example.test:9543",
      "basicAuthUser": "intec-preview",
      "dbState": "shared",
      "phaseDurations": {
        "queueMs": 1200,
        "lintMs": 18400,
        "buildMs": 745000,
        "startMs": 14200,
        "testMs": 92000
      },
      "resources": {
        "cpuPct": 12.4,
        "ramMb": 412,
        "maxCpuPct10m": 45.1,
        "maxRamMb10m": 620,
        "diskDeltaMb": 890,
        "warnLevel": "ok"
      },
      "blockedReason": null,
      "blockedMessage": null
    }
  ]
}
```

- `lifecycleState`: one of the 13 `PreviewState` values (`queued`, `running`, `linting`, `fixing`, `building`, `starting`, `testing`, `reviewing`, `pr_open`, `ready`, `blocked`, `merged`, `cancelled`).
- `kanbanColumn`: one of `Queue`, `Running`, `Build/Test`, `Fixing`, `Review`, `Ready`, `Blocked` (or `Archived` for `merged`/`cancelled`).
- `basicAuthUser` is returned; the basic auth password is **never** included.

---

### `GET /api/todos/:id`

Returns full detail for a single todo using the **exact same serializer** (`serializeTodoDetail`) as `intec todo show <id> --json`:

```json
{
  "schemaVersion": "1",
  "generatedAt": "2026-12-10T07:00:00.000Z",
  "id": 116,
  "title": "IK-25 Docker preview",
  "project": "demo-web",
  "agent": "pi",
  "model": "litellm/opencode_go/deepseek-v4.1-flash",
  "lifecycleState": "ready",
  "kanbanColumn": "Ready",
  "round": 1,
  "maxTestRounds": 3,
  "previewUrl": "https://demotest.t116.preview.example.test:9543",
  "basicAuthUser": "intec-preview",
  "dbState": "shared",
  "phaseDurations": {},
  "resources": null,
  "blockedReason": null,
  "blockedMessage": null,
  "warning": null,
  "preview": {
    "image_digest": "sha256:...",
    "context_digest": "sha256:...",
    "env_fingerprint": "sha256:...",
    "be_image_digest": "sha256:...",
    "be_sha": "abc1234",
    "schema_fingerprint": "sha256:...",
    "base_sha": "14bc85e",
    "tls": "caddy-internal",
    "lint": "pass",
    "degraded": false
  },
  "counters": {
    "test": 0,
    "lint": 0,
    "ci": 0,
    "review": 0
  },
  "phases": {
    "build": { "startedAt": "2026-12-10T06:30:00.000Z", "endedAt": "2026-12-10T06:42:25.000Z" }
  },
  "verdictSummary": {
    "overall": "pass",
    "testedSha": "deadbeef",
    "notTested": "none",
    "rows": []
  },
  "journalTail": []
}
```

`warning` is what the last dispatch looked twice at without stopping the worker (skill catalogue unreadable, fallback skill, a project skill shadowing the installed one); `null` when nothing. It is also on every todo of `GET /api/state`. `counters.review` is deprecated and always `0`: intec no longer runs its own review.

Returns `404` with the standard GAP-13 error JSON when `:id` does not exist.

---

### `GET /api/capacity`

Preserves all existing agent RAM fields (`schemaVersion`, `generatedAt`, `host`, `agents`, `budget`) and adds preview slice, CPU budget, slot, disk, and per-container `docker stats` telemetry:

```json
{
  "schemaVersion": "1",
  "generatedAt": "2026-12-10T07:00:00.000Z",
  "host": { "totalMb": 16000, "availableMb": 6400, "psiSome10": 0.4 },
  "agents": [],
  "budget": { "agentMemoryBudgetMb": 8192, "reservedMb": 700 },
  "slice": {
    "name": "intec-preview.slice",
    "status": "active",
    "memoryCurrentBytes": 2147483648,
    "memoryHighBytes": 9663676416,
    "memoryMaxBytes": 10737418240,
    "cpuQuotaPct": 300,
    "warnLevel": "ok"
  },
  "cpuBudget": { "used": 2, "total": 3 },
  "slots": {
    "worker": { "used": 1, "total": 2 },
    "previewBuild": { "used": 1, "total": 1 },
    "tester": { "used": 0, "total": 1 },
    "runningPreviews": { "used": 1, "total": 3 }
  },
  "disk": {
    "dockerRootDir": "/mnt/data/docker",
    "freeGb": 367,
    "buildCacheGb": 4.2,
    "floorGb": 25,
    "perTodoDelta": [{ "todoId": 116, "diskDeltaMb": 890 }]
  },
  "containers": [
    {
      "todoId": 116,
      "round": 1,
      "cpuPct": 12.4,
      "maxCpuPct10m": 45.1,
      "ramMb": 412,
      "maxRamMb10m": 620,
      "diskDeltaMb": 890,
      "warnLevel": "ok"
    }
  ]
}
```

- If a preview container exits while sampling, live CPU/RAM metrics are `null` (never HTTP `500`).
- `warnLevel`: `"ok"` (`< 75%`), `"warn"` (`>= 75%`), `"critical"` (`>= 90%`).

---

### `GET /api/skills`

The skills pi would load for a worker, read with `pi --mode rpc` (`get_commands`) in a project directory and cached per directory ([src/dashboard/skills.ts](../src/dashboard/skills.ts)):

- Query params: optional `project=<alias>` (defaults to the first registry entry; an unknown alias returns `404`), optional `refresh=1` to bypass the cache.
- `error` is non-null when pi could not be asked; `skills` is then empty or the last cached list.
- `defaultSkill` is what a worker runs when neither the todo (`--skill`) nor the project (`runner.skill`) names a skill: `defaults.skill` from `todos.yaml`, else `builtinSkill` (the built-in default, `DEFAULT_SKILL` in [src/todos/types.ts](../src/todos/types.ts)). The web shows these instead of hard-coding them.

```json
{
  "cwd": "/home/me/work/be",
  "fetchedAt": "2026-12-15T02:00:00.000Z",
  "error": null,
  "skills": [{ "name": "ak-cook", "description": "…", "scope": "user", "path": "/home/me/.pi/agent/skills/ak-cook/SKILL.md" }],
  "cached": true,
  "defaultSkill": "ak-vibe --beta",
  "builtinSkill": "ak-vibe --beta"
}
```

---

### `GET /api/todos/:id/preview-log`

Returns the secret-redacted build/lint log tail (max 2 MB) for a todo:

- Query params: optional numeric `round=<n>` (defaults to `item.preview.round`).
- Security: validates numeric `:id` and numeric `round`; never accepts arbitrary file paths (`../` or absolute paths return `400`/`403`).
- Response:

```json
{
  "schemaVersion": "1",
  "todoId": 116,
  "round": 1,
  "truncated": false,
  "log": "..."
}
```

---

## 3. Mutation Endpoints

### `POST /api/todos/:id/preview-access`

Used by the Dashboard **"Mở preview"** button. Reads the `0600` basic auth credential file server-side for the authenticated session:

```json
{
  "schemaVersion": "1",
  "previewUrl": "https://demotest.t116.preview.example.test:9543",
  "username": "intec-preview",
  "password": "<redacted-in-docs>"
}
```

Returns `401` if unauthenticated, `404` if the todo or preview URL does not exist.

---

### `POST /api/projects/config`

Partial update of one project's `runner:` config in `projects.yaml` (`agent`, `model`, `effort`, `skill`). Absent keys are untouched; `null` (or a blank string) clears that key, and a block left empty after clearing is removed. `skill` is `<name> [--flag | --flag=value …]` and goes through the same validator as `todo add --skill` ([src/todos/skill-spec.ts](../src/todos/skill-spec.ts)); clearing it falls back to `defaults.skill`. A write that changes the project also drops its retired `review:` block. Other keys (`stopAfterDone`, `idleGraceSec`, `verify`, `preview`, `capacity`) and YAML comments are preserved. The server broadcasts a fresh snapshot after a successful write.

Request body:

```json
{
  "name": "intec-kit",
  "runner": { "agent": "pi", "model": "litellm/opencode_go/deepseek-v4.1-flash", "effort": "high", "skill": "ak-cook" }
}
```

Response (`200`):

```json
{ "ok": true, "changed": true }
```

Returns `400` when the project is not in the registry, `name` is missing, a field has the wrong type/non-mapping block, `runner` carries an unknown key, `skill` is invalid, or the body carries `review` (the two-session review was removed, as `defaults.review` on `/api/settings`).

---

### `POST /api/queue/pause` & `POST /api/queue/resume`

Pauses or resumes queue dispatch globally or for a specific project, persisting `paused` in `todos.yaml` and appending to `preview-journal.jsonl` with `actor: "dashboard"` (or provided `actor` audit string). Active builds continue to completion when paused.

Request body (empty `{}` or omitted applies globally):

```json
{
  "project": "demo-web",
  "actor": "dashboard"
}
```

Response (`200`):

```json
{
  "schemaVersion": "1",
  "ok": true,
  "paused": {
    "global": false,
    "projects": ["demo-web"]
  }
}
```

---

### `POST /api/todos/:id/priority`

Sets integer `priority` on a todo (higher runs first in the `queued` worker queue; `slots.previewBuild` stays strict FIFO). Writes `todos.yaml` and `preview-journal.jsonl`.

Request body:

```json
{
  "priority": 10,
  "actor": "dashboard"
}
```

Response (`200`):

```json
{
  "schemaVersion": "1",
  "ok": true,
  "todoId": 116,
  "priority": 10
}
```

---

### `POST /api/todos/:id/close`

Closes a settled todo: removes each of its worktrees through Orca (`worktree rm --json`, with `--delete-branch` unless `keepBranch`), records what Orca proved about each local branch, then marks the todo closed. Requires `done`, `approved`, `cancelled`, `failed` or `blocked`; anything else must be stopped in Orca first. `done → approved` (unless CI gates block), `approved`/`cancelled` keep their state, and `failed`/`blocked` keep their state and original `error` (closing only removes the worktrees). Each close also removes `orphanWorktrees` left behind by a `retry`/`unblock`, and a worktree Orca reports as `worktree_not_found` counts as removed. The preview stack and `preview` field are cleared only after every worktree removal succeeds.

Request body (both fields optional):

```json
{
  "force": false,
  "keepBranch": false
}
```

- `force: true` discards uncommitted and untracked work in the worktree (Orca refuses without it).
- `keepBranch: true` keeps the local branch even when Orca can prove it was merged.

Response (`200`, every worktree removed):

```json
{
  "schemaVersion": "1",
  "ok": true,
  "item": { "id": 116, "state": "approved", "worktreePath": null, "worktrees": [], "closedAt": "2026-12-12T04:31:00.000Z" },
  "unlocked": [{ "id": 117, "name": "next job" }],
  "removed": ["/home/me/.orca/worktrees/be/todo-116"],
  "closed": [{ "path": "/home/me/.orca/worktrees/be/todo-116", "branchDeleteOutcome": "deleted" }]
}
```

Partial failure (`409`): worktrees that were removed are already gone from the todo, the failed paths stay on it so a second `close` retries only them:

```json
{
  "schemaVersion": "1",
  "ok": false,
  "error": {
    "code": "CONFLICT",
    "message": "close: 1/2 worktree chưa xoá — /path: Worktree has uncommitted or untracked changes.",
    "details": {
      "removed": ["/path/one"],
      "failed": [{ "path": "/path/two", "error": "Worktree has uncommitted or untracked changes.", "uncommitted": true }],
      "uncommitted": true
    }
  }
}
```

`uncommitted: true` is the signal the dashboard uses to offer a second, force confirmation. Getting the detail (`GET /api/todos/:id`) or `intec todo show <id> --json` returns `orphanWorktrees` when a retry or unblock detached older worktrees. A state that cannot be closed returns `400` with `code: "INVALID_TRANSITION"`; an unknown todo returns `404` with `code: "NOT_FOUND"`.

---

### Existing Todo Action Endpoints

- `POST /api/todos/:id/approve` — marks `done` todo `approved`, returns `{ ok: true, item, unlocked }`.
- `POST /api/todos/:id/cancel` — cancels any todo except `approved`/`merged`; if a preview build is active, kills the build worker and container within `<= 30s` and logs to `preview-journal.jsonl`.
- `POST /api/todos/:id/retry` — retries a `failed` todo (or unblocks a `preview:` todo in `blocked` state back to `queued`, preserving worktree/branch/PR and resetting counters per lifecycle rules).
- `POST /api/todos/:id/send` — sends follow-up instructions `{ "text": "..." }`.
- `POST /api/todos/:id/close` — removes the todo's worktrees through Orca and marks it closed; see the section above for its structured error shape.
- `GET /api/events` — Server-Sent Events (`message` snapshot frames matching `/api/state` keys + `capacity` frames).

---

## 4. Markdown Contracts (`/api/state.md` & `/api/todos/:id.md`)

`intec web` exposes deterministic, secret-free Markdown views for AI agents:

- **`GET /api/state.md`** (and **`GET /index.md`**):
  - Renders `# intec web snapshot` with `- Generated`, `- Runner`, `- Default model`, `- Default effort`, `- Max parallel`, `- Projects`, `- Todos`, followed by `## Todos` (one line per todo: `- #<id> [<state> (<phase>)] <name> | projects: ... | model: ...`) and `## Projects`.
  - Existing lines and structure are strictly preserved; preview/lifecycle additions are additive only so snapshot tests stay intact.
- **`GET /api/todos/:id.md`**:
  - Renders `# #<id> <name>` with project, state, attention reason, branch, worktree, agent, model, effort, timestamps, handoff files, `## Notify`, `## Preview`, and `## Lỗi` (plus additive preview summary/verdict fields without ever exposing cookies, passwords, or env values). Returns `404` when `:id` is missing.
- **`GET /?format=md`** and **`GET /?format=json`**:
  - Apply `filter`, `project`, `q`, `sort`, `dir` query parameters identically to the UI and `src/dashboard/ax.ts`.
- **`GET /llms.txt`**:
  - Machine-readable index of endpoints, actions, SSE events, and formats.
