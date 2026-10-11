# PUTY (terminal/SSH multiplexing) vận dụng vào quản lý đội agent: pi · Claude Code · Codex

- **Ngày research:** 2026-10-09 16:35 (Asia/Saigon)
- **Repo:** `/home/vif/tuan-vu/intec-kit` (branch `main`)
- **Câu hỏi:** vận dụng mô hình "PUTY" (terminal/SSH multiplexing) vào quản lý nhiều agent CLI, trọng tâm 4 phần: (1) tooling & đồng bộ config, (2) orchestration & phân vai, (3) vận hành & chi phí, (4) chuẩn nội dung prompt/rules.
- **Ghi chú về từ "PUTY":** không có framework nào tên PUTY cho AI agent (đã tra repo, skill/rule/agent của 4 harness và web; "puty" chỉ là viết tắt của *putty* trong bảng abbreviation). Theo xác nhận của bạn, ở đây PUTY = **mô hình dùng terminal multiplexing (kiểu PuTTY/tmux) để quản lý nhiều phiên agent** — report bám đúng nghĩa đó.

## TL;DR

Mô hình PUTY đúng, nhưng đừng tự viết lại nó. Chia làm 3 lớp, mỗi lớp đã có sẵn công cụ chín:

| Lớp | Việc | Dùng gì (máy này đã có) | Không nên tự làm |
|---|---|---|---|
| L1 — substrate | Pane/phiên per agent, đọc output, chờ trạng thái, remote SSH | `herdr` 0.9.3 (24 agent kinds, `agent prompt --wait`, `agent wait --until blocked`, `machine` SSH), `tmux` 3.4, `zellij` 0.44.2 | protocol mux riêng, PTY tự viết |
| L2 — isolation | Mỗi task một worktree + sandbox/permission | `git worktree`, `herdr worktree`, `claude --worktree`, `codex sandbox_mode` | wrapper git worktree tự chế |
| L3 — control plane | Queue slot, dashboard, kill switch, lịch sử/chi phí | `codex exec` / `pi -p --mode json` headless + log file, `orca` (worktree+terminal+session search), `ccusage`, Claude OTEL | web terminal scrape pane cho production |

Nguyên tắc xuyên suốt: **pane là bề mặt quan sát, không phải kênh điều phối.** Trạng thái thật phải nằm ở file / git branch / queue; pane chỉ để người xem.

---

## 0. Máy hiện tại (bằng chứng inventory)

| Thành phần | Phiên bản / đường dẫn | Ghi chú dùng cho report |
|---|---|---|
| pi | 1.1.0 (`~/.bun/bin/pi`) | `~/.pi/agent`: 119 skills, 16 agents, 8 rules, `sessions/`, `run-history.jsonl`, `pi-subagents/`; `--mode json\|rpc`, `-c/-r/--fork`, `settings.json.packages`, `compaction` |
| Claude Code | 2.1.283 | `~/.claude`: `skills/`, `hooks/`, `plugins/`, `projects/`, `sessions/`, `settings.json` |
| Codex CLI | 0.160.0 | `~/.codex`: `AGENTS.md`, `config.toml`, `agents/`, `hooks.json`, `plugins/`, `session_index.jsonl`, `logs_2.sqlite` |
| Multiplexer | herdr 0.9.3, tmux 3.4, zellij 0.44.2, screen | herdr đã hỗ trợ kind `pi\|claude\|codex\|gemini\|omp\|opencode\|…` (24 kind) |
| Orca CLI | có (`orca`) | worktree + terminal + `search` session + agent hooks (hooks.json của codex đang trỏ `ORCA_AGENT_HOOK_ROOT`) |

---

## 1. Tooling & đồng bộ config

### 1.1 Chuẩn chung đã hình thành (nên bám vào)

- **`AGENTS.md`** là chuẩn thực tế: Codex đọc native (root → cwd, gộp scoped); Claude Code đọc native từ **v2.1.277+** khi không có `CLAUDE.md`/`CLAUDE.local.md`; Cursor cũng hỗ trợ. Cách chia sẻ 1 file được Anthropic khuyến nghị: `CLAUDE.md` chỉ chứa `@AGENTS.md` + phần Claude-only.
- **`SKILL.md`** là spec mở (agentskills): frontmatter `name`/`description` + markdown + `scripts/ references/ assets/`. Claude Code và Codex/ChatGPT đều đọc; discovery path khác nhau nhưng nội dung dùng lại được.
- **Cảnh báo shadowing:** `CLAUDE.md` gốc làm Claude bỏ qua `AGENTS.md`. Nếu Codex là chủ root `AGENTS.md`, cấu hình generator (rulesync) với `includeRoot: false` và giữ `.claude/rules/` cho phần riêng.

### 1.2 Ba cách phân phối, và chỗ đứng của intec-kit

| Cách | Công cụ | Hợp với |
|---|---|---|
| Copy + lockfile hash | **intec-kit** (đang dùng), `intec status` phát hiện drift | Nhiều harness không có store chung (pi, omp). Đây là lý do intec-kit vẫn cần |
| Generator 1 nguồn → N file native | `dyoshikawa/rulesync` (rules/skills/MCP/hooks/commands), `obielin/agentsync`, `PanisHandsome/ai-rules-sync` | Nếu sau này bỏ copy và muốn 1 nguồn `.rulesync/` |
| Phân phối native | Claude plugin + marketplace (`plugin.json`, `marketplace.json`, `claude plugin install --scope user\|project`, managed `enabledPlugins`), pi `settings.json.packages`, codex `plugins/` | Rollout trong team, version hoá, không cần CI copy |

Khuyến nghị: **giữ intec-kit làm lớp apply**, nhưng đổi nguồn nội dung cho DRY:

1. Một file policy chung (`AGENTS.md` fragment) → symlink/`@AGENTS.md` cho Claude.
2. Chỉ tách file khi harness thực sự khác (hook, TOML agent của codex, rule scoped của claude).
3. Thêm bước kiểm tra trong `intec status`/CI: cấm root `CLAUDE.md` chứa nội dung policy (chỉ được là `@AGENTS.md`).

### 1.3 Surface per harness (để biết cái gì copy được, cái gì không)

| Loại | pi | Claude Code | Codex |
|---|---|---|---|
| Policy repo | `AGENTS.md`, `CLAUDE.md`, `--append-system-prompt` | `CLAUDE.md`, `@AGENTS.md`, `.claude/rules/` | `AGENTS.md`, `~/.codex/AGENTS.md`, `.codex/config.toml` |
| Skill | `~/.pi/agent/skills/`, `--skill`, `--no-skills` | `~/.claude/skills/`, plugin `skills/` | skills theo spec SKILL.md, `plugins/` |
| Subagent | `~/.pi/agent/agents/` + pi-subagents | `.claude/agents/*.md` (project subagent nên commit) | `~/.codex/agents/` (định nghĩa TOML) |
| Rule/hook máy móc | `~/.pi/agent/rules/` | `hooks` trong settings, plugin hooks | `hooks.json`, `[otel]` trong config.toml |
| Đóng gói | `packages` trong settings.json | plugin/marketplace | `plugins/` |

Bẫy: resource `agent`/`rule` của intec-kit chỉ map được vào harness có thư mục tương ứng; codex **chỉ nhận `skill`** qua file drop (subagent codex đăng ký qua TOML) — đã ghi đúng trong README repo, giữ nguyên.

---

## 2. Orchestration & phân vai

### 2.1 Primitive song song của từng hãng (2026-10)

```mermaid
flowchart LR
  subgraph In-session
    A1[Claude: subagents] --> A2[Pi: subagents / workflow lanes]
    A3[Codex: TOML subagents + spawn_agents_on_csv]
  end
  subgraph Cross-session
    B1[Claude: agent teams + cross-session messaging]
    B2[Codex: /agent - /fork - /side]
    B3[Pi: sessions fork + bg_run notify]
  end
  subgraph Isolation
    C1[git worktree per task]
    C2[sandbox / permission mode]
  end
  In-session --> C1
  Cross-session --> C1
  C1 --> C2
```

| Harness | Primitive | Khi dùng |
|---|---|---|
| Claude Code | subagents (`.claude/agents/`, context riêng) | việc tập trung trong 1 phiên |
| Claude Code | agent teams (lead + teammates, message chéo) | nhiều phiên phối hợp, cần trao đổi trực tiếp |
| Claude Code | background agents, `--worktree`, `.worktreeinclude` | chạy song song không đụng file |
| Codex | subagents TOML, `[features] collab = true` | chia nhánh thăm dò/impl song song |
| Codex | `/side` (ephemeral), `/fork` (bền), `/agent` (chuyển thread) | câu hỏi phụ vs nhánh công việc thật |
| Codex | `codex exec` | headless cho CI/queue — **đúng cho control plane** |
| pi | pi-subagents (workflow script, `runs.all`, lanes), `bg_run` + notification | delegate có kiểm soát, chạy nền không cần wake-poll |
| pi | `-p --mode json`, `--session-id`, `--fork` | headless, resume/fork theo id |

**Bug cần nhớ:** Claude issue #33045 — `isolation: "worktree"` bị bỏ qua im lặng với team agent. Nghĩa là *đừng tin flag*, hãy verify bằng `git worktree list` (hoặc `herdr worktree list`) trước khi cho 2 agent ghi cùng repo.

### 2.2 Phân vai khuyến nghị (một writer cho mỗi worktree)

| Vai | Agent hợp nhất | Gate |
|---|---|---|
| Plan/scout | Claude Code hoặc pi (đọc nhiều, context dài) | plan phải có acceptance criteria |
| Implement | Codex hoặc pi | 1 writer / worktree |
| Test/CI | headless (`codex exec`, `pi -p`) trong worktree | fail ⇒ không merge |
| Review khác hãng | agent hãng **khác** người viết code | review độc lập, không tự duyệt |
| Điều phối | herdr (kind-aware) hoặc AgentDeck control plane | kill switch theo PGID |

Cross-vendor review là lợi ích rẻ nhất và lớn nhất khi bạn đã có 3 harness: người viết là Codex thì reviewer là Claude/pi, và ngược lại. Không cần hạ tầng gì thêm.

### 2.3 Chọn multiplexer nào cho việc gì

- **herdr**: mạnh nhất cho slot model vì nó *hiểu* agent — `agent wait --until blocked` phát hiện agent đang chờ approval (thứ mà scrape pane thường đoán sai), có `worktree create`, `notification show`, `machine` cho SSH, IDs ổn định (`w1:t1`, `w1:p1`). Lưu ý skill nội bộ: chỉ điều khiển khi `HERDR_ENV=1`.
- **zellij**: layout KDL version-hoá + session resurrection + `subscribe` output JSON → tốt cho setup "planner + 3 impl + test + logs" tái lập được.
- **tmux**: control mode + `send-keys`/`capture-pane`/`wait-for` → chọn khi cần chạy mọi nơi qua SSH hoặc viết supervisor riêng.
- **orca**: worktree + terminal + browser + `search` session trong một CLI; hooks codex/claude đã cài trên máy này.

**Cái nên cắt (YAGNI):** với AgentDeck MVP, đừng xem pane là nguồn sự thật. Chạy worker bằng `codex exec` / `pi -p --mode json` trong worktree, ghi log ra file, dashboard read file + tail qua WebSocket. Xterm.js live terminal chỉ là tiện ích dev, không phải đường ống điều phối; bỏ nó thì kill switch (`process.kill(-pgid, 'SIGKILL')`) và state machine vẫn chạy đúng. Điều này cũng xoá luôn nhu cầu parse ANSI/alternate-screen — thứ mà chính herdr phải cảnh báo là có giới hạn.

---

## 3. Vận hành & chi phí

### 3.1 Đo lường (đừng tự đếm token)

- **Claude Code OTEL:** `CLAUDE_CODE_ENABLE_TELEMETRY=1` + biến OTLP; export 8 counter (session, token, estimated cost, LOC, commit, PR, code-edit decision, active time), metrics/logs/traces là 3 exporter riêng; mặc định gắn `session.id` và `user.account_uuid`, temporality **delta** (Prometheus cần convert). Có dashboard Grafana dựng sẵn.
- **Codex OTEL:** bảng `[otel]` trong `config.toml`, `exporter = "otlp-http"|"otlp-grpc"`, **mặc định tắt**; crate `codex-otel` phát log event mỗi run (request, tool approval, tool result).
- **pi:** `~/.pi/agent/run-history.jsonl` (agent, status, duration, task hash) + session JSONL; chi phí per-model theo dõi qua provider (máy này phần lớn route qua 9router → cost hiển thị 0, nên OTEL/ccusage là nguồn thật).
- **Cả hai hãng:** `npx ccusage@latest` và `ccusage codex daily|session`; `/usage` (Claude), `/status` (Codex) cho quota thật.

### 3.2 Session: resume / fork / tìm lại

- Claude: `--continue`, `--resume`, fork; giới hạn là `/resume` chỉ thấy session của project hiện tại → dùng `cc-sessions`/`cc-session-resumer`/`claude-code-sessions-manager` khi làm nhiều repo.
- Codex: session có `meta.json` / `transcript.jsonl` / `state.json` + `refs/parent|children` (fork được), `session_index.jsonl`.
- pi: `-c`, `-r`, `--session-id`, `--fork`, `--export file.html`.
- Orca `search`: tìm full-text session của agent trên host — hữu ích khi có nhiều máy.

### 3.3 Attention & thông báo (thay cho "ngồi nhìn pane")

- herdr: `agent wait --until blocked` + `notification show`.
- Claude: hook `Notification` (bắn khi cần input) — lưu ý issue #10168: `Stop` không bắn khi agent dừng giữa chừng để hỏi permission, nên hook `Notification`/`PermissionRequest` mới là cái cần.
- Codex: `hooks.json` (máy này đã có hook `Interrupt` → orca agent-hooks).
- pi: `bg_run` với notify mặc định (callback wake session) — không cần poll.

### 3.4 Sandbox & quyền (bắt buộc khi chạy unattended)

- **Codex:** mặc định read-only tới khi bạn trust working dir; `approval_policy` ∈ `untrusted|on-request|on-failure|never` (tên enum thay đổi giữa các bản — check `config-reference`), `sandbox_mode` ∈ `read-only|workspace-write|danger-full-access`, network mặc định tắt. Config project `.codex/config.toml` chỉ được nạp khi trust project.
- **Claude:** từ 2.1.283 (đúng bản đang cài) **auto mode là permission mode mặc định** cho TUI — có classifier review thay vì bạn duyệt từng lệnh; Bash sandbox do OS enforce cho shell command; có sandbox environments (per-command → container/VM). Lưu ý: sandbox **không** đọc `~/.claude` của host → config user-level mất tác dụng trong sandbox.
- Nguyên tắc: worktree + sandbox + `approval_policy: on-request` là mức an toàn tối thiểu; `--dangerously-skip-permissions` / `danger-full-access` chỉ trong container dùng một lần.

### 3.5 Vệ sinh vận hành

- Codex `logs_2.sqlite` / `-wal` phình và giữ inode sau khi xoá (issue #31478, #22444) ⇒ thêm job dọn định kỳ, kiểm tra `du ~/.codex`.
- Giới hạn tải: số slot song song thực tế phải ≤ (rate limit của provider) / (token per task). Với lane rẻ (vd. model flash qua 9router như `settings.json.compaction.modelOverrides` đang cấu hình) nên tách lane "đọc/kiểm tra" khỏi lane "viết code".

---

## 4. Chuẩn nội dung prompt/rules (DRY)

Nguyên tắc phân xử khi có 4 harness:

| Loại nội dung | Nên nằm ở | Vì sao |
|---|---|---|
| Quy ước repo, lệnh build/test, style | `AGENTS.md` (+ `CLAUDE.md` = `@AGENTS.md`) | mọi harness đọc được, repo tự nhiên version hoá |
| Quy trình dài, nhiều bước, ít khi dùng | skill (`SKILL.md`) | progressive disclosure: metadata trước, nội dung khi cần |
| Ràng buộc máy móc (deny tool, format sau edit, notify) | hook/rule của từng harness | không thể diễn đạt bằng lời khuyên; không viết lại 4 lần |
| Riêng harness (TOML subagent của codex, plugin của claude) | file native của harness đó | không có tương đương chung, đừng cố ép |
| Trạng thái/drift của bản cài | `.intec-lock.json` + `intec status` | chống "local-modified" âm thầm |

Cạm bẫy đã gặp trong chính repo này: nội dung project-local của pi chỉ được nạp khi project trusted (`defaultProjectTrust`, `--approve`) — nếu policy quan trọng nằm trong project-local file, agent sẽ chạy thiếu luật ở lần đầu. Giữ policy ở `AGENTS.md` cấp repo (không cần trust) và để project-local chỉ cho thứ phụ.

---

## 5. Đề xuất áp dụng cho intec-kit / AgentDeck (thứ tự làm)

1. **DRY hoá nguồn policy:** tách `AGENTS.md` dùng chung khỏi `CLAUDE.md` (chỉ `@AGENTS.md`), thêm check vào `intec status` để bắt shadowing.
2. **Chốt lớp multiplexer = herdr cho dev, headless cho pipeline.** Trong AgentDeck MVP, worker = `codex exec` / `pi -p --mode json` trong `/worktrees/issue-<ID>`, log ra file; xterm.js để sau.
3. **Thêm slot guard thật:** trước khi cấp worktree, verify isolation bằng `git worktree list` (đừng tin flag của hãng) + File Ownership Lock đã có trong spec MVP.
4. **Bật đo lường trước khi scale:** `CLAUDE_CODE_ENABLE_TELEMETRY=1` (hoặc tối thiểu chạy `ccusage` trong CI tuần) và `[otel]` cho codex; nếu không có số thì "5 slots" là con số cảm tính.
5. **Review chéo hãng là gate cứng:** người viết Codex ⇒ reviewer Claude/pi và ngược lại; ghi rõ trong `AGENT_PLAN.md` sinh trong worktree.
6. **Không xây:** protocol mux riêng, web terminal như đường ống chính, dashboard tự parse pane cho state machine, sync generator kiểu rulesync khi vẫn còn pi/omp — chưa cần.

Lộ trình 3 bước: (a) DRY hoá `AGENTS.md` + check shadowing → (b) chuyển worker sang headless + log file, đo bằng ccusage/OTEL → (c) thêm review chéo hãng và slot guard.

## Nguồn

Độ tin cậy: tài liệu chính chủ > issue GitHub > blog/tool repo. Tất cả claim phiên bản/đường dẫn đã đối chiếu máy hiện tại.

Chuẩn & phân phối
1. AGENTS.md — https://agents.md/
2. Claude Code memory (AGENTS.md, `@AGENTS.md`, shadowing) — https://code.claude.com/docs/en/memory
3. Codex `agents_md.rs` (discovery) — https://github.com/openai/codex/blob/main/codex-rs/core/src/agents_md.rs
4. Agent Skills spec — https://github.com/agentskills/agentskills
5. OpenAI Skills guide — https://developers.openai.com/api/docs/guides/tools-skills
6. Claude Code plugins (marketplace, org rollout, security) — https://code.claude.com/docs/en/plugins · /plugins/org · /plugins/security
7. rulesync — https://github.com/dyoshikawa/rulesync/ · https://rulesync.dyoshikawa.com/reference/file-formats.html
8. agentsync — https://github.com/obielin/agentsync · ai-rules-sync — https://github.com/PanisHandsome/ai-rules-sync

Orchestration & isolation
9. Claude Code run agents in parallel — https://code.claude.com/docs/en/agents
10. Claude Code worktrees — https://code.claude.com/docs/en/worktrees
11. Claude Code agent teams — https://code.claude.com/docs/en/agent-teams
12. Claude Code subagents — https://code.claude.com/docs/en/sub-agents
13. Claude Code cross-session messaging — https://code.claude.com/docs/en/cross-session-messaging
14. Bug #33045 (isolation worktree bị bỏ qua) — https://github.com/anthropics/claude-code/issues/33045
15. Codex subagents — https://developers.openai.com/codex/subagents · /fork · /side: https://codex.danielvaughan.com/2026/07/20/three-parallel-work-primitives-codex-cli-agent-fork-side-concurrency/
16. Codex collab mode (feature flag) — https://github.com/openai/codex/discussions/11041
17. claude-squad (tmux + worktree) — https://github.com/smtg-ai/claude-squad
18. vibe-kanban (đang sunset) — https://github.com/BloopAI/vibe-kanban/
19. Zellij layouts/CLI recipes/resurrection — https://zellij.dev/documentation/cli-recipes.html
20. tmux control mode / advanced use — https://github.com/tmux/tmux/wiki/Control-Mode

Vận hành, chi phí, sandbox
21. Claude Code monitoring (OTEL 8 counter) — https://code.claude.com/docs/en/monitoring-usage · costs: /docs/en/costs
22. Codex OTEL — https://github.com/openai/codex/blob/main/codex-rs/otel/README.md
23. Codex config reference & sandbox/approvals — https://developers.openai.com/codex/config-reference · /codex/agent-approvals-security.md
24. Claude Code permission modes / sandboxing / sandbox environments — https://code.claude.com/docs/en/permission-modes · /sandboxing · /sandbox-environments
25. Claude Code hooks (Notification) + issue #10168 — https://code.claude.com/docs/en/hooks · https://github.com/anthropics/claude-code/issues/10168
26. ccusage — https://www.npmjs.com/package/ccusage
27. Codex session persistence — https://codex.danielvaughan.com/2026/04/13/codex-cli-session-persistence-resume-fork-analytics/
28. Codex logs_2.sqlite phình — https://github.com/openai/codex/issues/31478 · /issues/22444
29. cc-sessions — https://github.com/chronologos/cc-sessions

Nội bộ: `docs/AGENTDECK_MVP_SPEC.md`, `README.md` (intec-kit), `~/.pi/agent/skills/herdr/SKILL.md`, `herdr --help`, local `~/.codex/hooks.json`, `~/.claude/settings.json`, `~/.pi/agent/settings.json`.

## Câu hỏi chưa giải quyết

1. "PUTY" gốc bạn gặp ở đâu (link/tài liệu)? Nếu nó là một framework cụ thể chứ không phải ẩn dụ terminal, kết luận ở §2.3 có thể cần chỉnh.
2. herdr 0.9.3 là bản khá mới — cần kiểm tra `herdr status` (client/server version) trước khi tự động hoá production.
3. Chưa test thực tế `cc-sessions` và `orca search` trên máy này (mới chỉ đọc tài liệu, chưa chạy).
4. Chưa đo chi phí thật: cần bật OTEL/ccusage vài ngày mới biết "5 slots" có vượt rate limit không.
