# DESIGN.md — `intec web` Control Room

## Brand Essence
Loopback agent control room for local Orca worktrees, queued briefs, and strict pi model enforcement.

## Design Brief
- **Register:** Product (density 6, variance 3, motion 2).
- **Scene:** A senior engineer monitoring local AI coding agents on desktop, split-screen, or tablet in a dim workspace, checking approvals and model policy every few minutes.
- **Direction:** Industrial precision control-room dark UI. Hairline borders, surface-tint elevation, tabular numerals, and explicit status icons + words (never color alone).
- **Signature:** Persistent Model Policy & Queue Pulse status in the shell + inline model-enforcement telemetry (configured vs actual model, or clear unconfigured block state) + `Ctrl/Cmd+K` command palette.

## Color Tokens (OKLCH, Hue 250)
| Role | Token | Value | Usage |
|---|---|---|---|
| Canvas | `--color-canvas` | `oklch(14.5% 0.009 250)` | App shell background |
| Sunken | `--color-sunken` | `oklch(12% 0.008 250)` | Inputs, code blocks, filter wells |
| Surface | `--color-panel` | `oklch(18% 0.011 250)` | Cards, sidebar, tables, drawers |
| Surface Elevated | `--color-panel-2` | `oklch(21.5% 0.012 250)` | Hover rows, active nav, secondary buttons |
| Hairline Border | `--color-line` | `oklch(27% 0.011 250)` | Table dividers, card borders |
| Strong Border | `--color-line-strong` | `oklch(34% 0.013 250)` | Active tabs, inputs, overlays |
| Text Primary | `--color-ink` | `oklch(94% 0.005 250)` | Headings, primary cells |
| Text Muted | `--color-ink-dim` | `oklch(76% 0.011 250)` | Descriptions, secondary columns |
| Text Subtle | `--color-ink-faint` | `oklch(66% 0.012 250)` | Micro-labels, timestamps (>= 4.5:1 on panel) |
| Accent (Mint) | `--color-accent` | `oklch(76% 0.13 158)` | Primary CTA, focus ring, ready/approved state |
| On Accent | `--color-on-accent` | `oklch(15% 0.02 158)` | Text on solid accent primary buttons |
| Attention | `--color-attention` | `oklch(80% 0.13 78)` | Pending approval, waiting agent, drift warning |
| Progress | `--color-progress` | `oklch(74% 0.13 248)` | Active running / syncing state |
| Danger | `--color-danger` | `oklch(70% 0.16 22)` | Failed, blocked, unconfigured model error |

## Typography
- **UI Sans:** `"Inter", "IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, sans-serif`
- **Code / IDs / Model Refs:** `"JetBrains Mono", "SF Mono", Menlo, ui-monospace, monospace`
- **Scale:** `12px` labels/meta, `13px` table cells/controls, `14px` body, `16px` mobile inputs & drawer titles, `18px` section/KPI numbers, `20px` page titles.
- **Numerals:** `font-variant-numeric: tabular-nums` on all counters, todo IDs, token meters, and relative timestamps.

## Spacing, Radius, and Depth
- **4pt scale:** `4, 8, 12, 16, 24, 32px`. Intra-group gaps `8-12px`; inter-section gaps `24-32px`.
- **Radius:** `6px` controls/badges, `8px` cards/tables/panels, `10px` dialogs.
- **Depth:** Hairlines + surface-tint elevation; layered shadows only on floating overlays (`--shadow-overlay`).

## Motion
- State transitions only (`120ms` press/toggle, `180ms` hover/panel/drawer enter, `cubic-bezier(0.25, 1, 0.5, 1)`).
- Never use `transition: all`; animate only `transform`, `opacity`, `color`, `background-color`, `border-color`.
- `@media (prefers-reduced-motion: reduce)` sets durations to `0ms` and disables pulse/spin animations.

## Breakpoints & Touch Targets
- Verified viewports: `375x812` (mobile cards + slide-over nav drawer), `768x1024` (tablet drawer + responsive layout), `1440x900` (desktop 240px/64px collapsible sidebar).
- Touch devices (`pointer: coarse`): interactive controls expand to `>= 44px` height.

## Copy & UX Rules
- Vietnamese with full diacritics, verb-first action labels (`Lưu cài đặt`, `Thêm dự án`, `Xoá bộ lọc`).
- Zero em-dashes (`—`) in visible UI copy; use `·`, `:`, or plain sentences.
- Every state change gives immediate feedback (toast, inline banner, or loading spinner).
- Filters, view, search query, and open drawer live in URL query params.

## Lifecycle and capacity
- **13-State Lifecycle Projection:** Every todo projects deterministically from `todos.yaml` into `queued`, `running`, `linting`, `fixing`, `building`, `starting`, `testing`, `reviewing`, `pr_open`, `ready`, `blocked`, `merged`, or `cancelled`, backed by append-only `preview-journal.jsonl`.
  - **7-Column Kanban Alignment:** `Queue` (`queued`), `Running` (`running`, `linting`), `Build/Test` (`building`, `starting`, `testing`), `Fixing` (`fixing`), `Review` (`reviewing`, `pr_open`), `Ready` (`ready`), and `Blocked` (`blocked`); `merged` and `cancelled` remain accessible outside the active columns via state filter.
- **4-Tier Capacity Model:**
  1. `intec-preview.slice` (`MemoryHigh=9G`, `MemoryMax=10G`, `CPUQuota=300%`) bounds all builder and preview containers (`degraded` warning banner when `slice.status === 'none'`).
  2. `capacity.cpu_budget` (`3` cores) arbitrates `build` and L1 `verify` admission FIFO.
  3. `preview.build` (`2` CPU / `3 GB` RAM, `slots.previewBuild = 1`) caps `docker buildx`.
  4. `preview.run` (`1.5` CPU / `2 GB` RAM, `max_running_previews = 3`) caps each running preview container.
- **Control-Room UI Alignment:**
  - **Status tokens:** `--color-progress` (`running`, `linting`, `building`, `starting`, `testing`, `reviewing`), `--color-attention` (`queued`, `fixing`, `pr_open`, `75%` resource warning), `--color-accent` (`ready`, `merged`), `--color-danger` (`blocked`, `90%` resource critical).
  - **Cards & Drawer:** Show `#id`, project, agent/model, round `n/3`, phase durations (`tabular-nums`), CPU/RAM/disk delta chip (`diskDelta = containerSize + imageSize`), `blocked_reason`, **"Mở preview"** action (reads `0600` basic auth server-side via `POST /api/todos/:id/preview-access`; password never rendered in DOM/JSON), build log drawer (`GET /api/todos/:id/preview-log`), and the test-data warning badge (`dữ liệu test, không phải môi trường thật`) when `dbState === 'shared'`.
  - **Queue & Capacity Views:** Keep `pause`/`resume`/`priority` controls in Queue only (never on Kanban cards); display Queue build ETA p50 (`—` when `< 5` samples) alongside `intec-preview.slice` `memory.current / 10 GB` and `DockerRootDir` disk usage.
