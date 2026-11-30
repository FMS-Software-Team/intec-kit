# Nghiên cứu: sub-process trong Claude Code

> Khảo sát lúc 2026-11-19T13:55+07:00 · Đối tượng đo: Claude Code **2.1.326** (binary tại `~/.local/share/claude/versions/2.1.326`) · Tài liệu chính thức cập nhật tới v2.1.314 · Tác giả: research pass trên máy `vif`

## Kết luận trước

**Không có "sub process" cho agent trong Claude Code.** Thứ mọi người gọi là subagent (tool `Task`, từ 2.1.63 đổi tên thành `Agent`) chỉ là **một vòng lặp agent thứ hai chạy trong cùng process với session cha**: cùng PID, cùng event loop, nhưng có context window, system prompt, tool pool, permission mode và file transcript riêng. Nó không fork process, không spawn `claude` con.

Tiến trình OS thật chỉ xuất hiện ở bốn chỗ: lệnh Bash/Monitor (một process mỗi lệnh), hook (một process mỗi lần chạy), MCP stdio server và language server (process thường trú), và các **session/teammate tách process** (`claude --bg` dưới supervisor daemon, teammate mở trong tmux/iTerm2).

| Tầng | Đơn vị thực thi | Process riêng? | Vòng đời | Giao tiếp |
| :- | :- | :- | :- | :- |
| Subagent (`Agent` tool) | Sidechain agent loop trong process cha | Không | Ngắn, tới `maxTurns`; resume được | Trả kết quả qua tool result; resume bằng `SendMessage` |
| Teammate in-process (agent teams) | `runInProcessTeammate` → `runAgent`, cách ly bằng `AsyncLocalStorage` | Không | Dài, idle chờ việc | Message trực tiếp giữa teammate |
| Teammate split-pane | Một CLI `claude` trong pane tmux/iTerm2 | Có | Dài, như trên | Message + mailbox file |
| Background session (`claude --bg`, agent view) | Một process `claude` dưới supervisor | Có | Tới khi supervisor stop hoặc session xong | `claude attach`, `SendMessage` |

```mermaid
flowchart TB
  subgraph P["1 process claude (PID duy nhất)"]
    M["Main session"] --> S1["Subagent A: sidechain"]
    M --> S2["Subagent B: sidechain"]
    M --> T["Teammate in-process"]
  end
  M -.-> X["Bash / Monitor / hook: process con mỗi lần chạy"]
  M -.-> MCP["MCP stdio server / language server: process thường trú"]
  SUP["supervisor daemon"] --> BG["background session: process claude riêng"]
  TMUX["tmux / iTerm2 pane"] --> TP["teammate pane: process claude riêng"]
```

## 1. Subagent là sidechain, không phải process

Ở mức source, `AgentTool/runAgent.ts` gọi lại chính `query()` của agent loop. Một subagent vì thế có đủ: message array riêng, tool pool riêng, system prompt riêng, permission mode riêng, model loop riêng, streaming riêng và transcript ghi tăng dần. Nó không phải hàm helper đồng bộ, cũng không phải một lần gọi LLM duy nhất. Phân tích source độc lập mô tả đúng mô hình này, và gọi subagent là "a real sidechain agent loop, not a helper function".

Hệ quả thực dụng: subagent **không có PID**, không thể `kill` bằng process, không bị ảnh hưởng bởi `ulimit`/container riêng, và mọi subagent trong một session chia sẻ một event loop. Muốn cách ly ở mức process thì phải dùng background session hoặc teammate pane.

### 1.1 Bằng chứng thu được trên máy này

Transcript của một subagent nằm trong thư mục của session cha, không phải một session mới:

```text
~/.claude/projects/<project>/<sessionId>/subagents/agent-<agentId>.jsonl
~/.claude/projects/<project>/<sessionId>/subagents/agent-<agentId>.meta.json
```

Bản ghi đầu tiên của transcript subagent (rút gọn từ `469705b6-.../subagents/agent-a03837ca3d5830eeb.jsonl`):

```json
{"parentUuid":null,"isSidechain":true,"agentId":"a03837ca3d5830eeb",
 "promptId":"519267cd-...","type":"user","sessionId":"469705b6-beb2-43f4-b313-e8d99f8f239c",
 "entrypoint":"cli","version":"2.1.318"}
```

`sessionId` trùng session cha, `isSidechain: true`, `agentId` riêng, `parentUuid: null`. Metadata đi kèm:

```json
{"agentType":"code-reviewer","isBuiltIn":false,"launchedWithDefaults":true,
 "description":"Review pending HRM changes","toolUseId":"call_00_...",
 "spawnDepth":1,"requestShape":"background","requestNonInteractive":true,
 "pickedEffortModel":"flash[1m]","finished":true}
```

`toolUseId` nối subagent về đúng tool call `Agent` trong session cha. Cùng một data model đó, background session lại có `sessionId` riêng và file transcript riêng ở cấp project — dấu hiệu rõ ràng của ranh giới process khác nhau.

Phía session cha, tool call có dạng (quan sát trên 2.1.318):

```json
{"name":"Agent","input":{"description":"...","prompt":"...","subagent_type":"code-reviewer"}}
```

Không có tham số `run_in_background` trong call: chế độ nền/foreground do CLI quyết định theo cấu hình.

## 2. Cấu hình subagent

### 2.1 Phạm vi và thứ tự ưu tiên

| Vị trí | Phạm vi | Ưu tiên |
| :- | :- | :- |
| Managed settings | Toàn tổ chức | 1 (cao nhất) |
| `--agents` (JSON hoặc đường dẫn file khi `-p`) | Session hiện tại | 2 |
| `.claude/agents/` (quét ngược lên root repo, cộng `--add-dir`) | Project | 3 |
| `~/.claude/agents/` | Mọi project | 4 |
| `agents/` trong plugin | Nơi plugin bật | 5 |

Thư mục được quét đệ quy; định danh chỉ lấy từ frontmatter `name`. Trùng tên trong cùng một thư mục thì chỉ một file được nạp, thứ tự phụ thuộc filesystem (không có quy tắc tài liệu hoá) — `/doctor` cảnh báo trường hợp này.

### 2.2 Frontmatter có tác động thật

Chỉ `name` và `description` là bắt buộc. Các field còn lại đáng chú ý:

| Field | Tác dụng |
| :- | :- |
| `tools` / `disallowedTools` | Allowlist/denylist; `disallowedTools` áp trước. `Agent(type,...)` chỉ có nghĩa khi agent chạy làm main thread qua `claude --agent` |
| `model` | `sonnet`, `opus`, `haiku`, `fable`, model ID đầy đủ hoặc `inherit` |
| `permissionMode` | `default`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`, `plan` |
| `maxTurns` | Chạm trần thì trả output đánh dấu partial; resume được |
| `isolation: worktree` | Copy repo trong git worktree tạm, dọn nếu không có thay đổi |
| `memory` | Bộ nhớ bền `user` / `project` / `local` |
| `skills` | Nạp **toàn văn** skill vào context lúc khởi động |
| `mcpServers`, `hooks` | Giới hạn theo subagent; **bị bỏ qua với plugin agent** |
| `omitClaudeMd` | Không nạp CLAUDE.md user/project/local |
| `background: true` | Ép chạy nền kể cả khi Claude muốn chờ |
| `autoCompactWindow` | Hạ ngưỡng auto-compact, tối thiểu `100000` |
| `effort`, `experimental.cacheTtl` | Effort level; TTL prompt cache `5m`/`1h` |

Field lạ bị **bỏ qua im lặng**. Từ 2.1.296, `claude --debug` ghi vào `~/.claude/debug/<session-id>.txt` tên field không nhận ra (kèm gợi ý field gần đúng) — đây là cách duy nhất để phát hiện lỗi chính tả frontmatter.

### 2.3 Built-in

`Explore` (read-only, bỏ CLAUDE.md + git status, nhận tham số độ sâu quick/medium/very thorough), `Plan` (chỉ trong plan mode), `general-purpose` (mọi tool của subagent), `claude` (catch-all, cũng là agent mặc định của background session), `statusline-setup`, `claude-code-guide` (Haiku). `Explore` và `Plan` là one-shot: **không trả agent ID nên không resume được**.

## 3. Vòng đời và điều khiển

### 3.1 Nền hay foreground

Mặc định subagent do main conversation spawn chạy **nền**; main session tiếp tục làm việc và nhận kết quả như một notification ở lượt sau. Foreground xảy ra khi tắt fork mode (`CLAUDE_CODE_FORK_SUBAGENT=0`) hoặc đặt `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`. Background subagent bị cắt bớt built-in tool (giữ Read/Grep/Glob/LSP/Bash/Edit/Write/WebFetch/WebSearch/TodoWrite/Skill/ToolSearch/EnterWorktree/ExitWorktree/Monitor/TaskStop/SendMessage/Artifact và toàn bộ MCP tool), nên cùng một định nghĩa có thể chạy được ở nền nhưng thiếu tool ở foreground hoặc ngược lại.

Permission prompt của subagent nền được đẩy lên session chính và nêu tên subagent; Esc từ chối đúng một tool call.

### 3.2 Nesting và đồng thời

- Mặc định subagent được spawn subagent tới **3 lớp** dưới main; tới hạn thì tool `Agent` bị thu hồi (fork thì vẫn thấy tool nhưng gọi sẽ lỗi). Đổi bằng `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`; đặt `1` là tắt nesting.
- Mặc định **20 subagent chạy đồng thời**; vượt thì tool trả `Concurrent subagent limit reached... Do not retry.` Đổi bằng `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`. Resume một subagent đã xong **không** kiểm tra limit, nên có thể đẩy số đang chạy vượt trần.
- Không có trần tổng số subagent trong một session theo tài liệu. Binary 2.1.326 vẫn còn chuỗi `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION` (không có trong docs) — xem mục 7.

### 3.3 Resume và fork

Mỗi lần gọi `Agent` là một instance mới. Muốn nối tiếp thì dùng `SendMessage` với agent ID (hoặc tên) làm `to`; subagent chạy lại dưới **cùng ID**, giữ nguyên lịch sử, và có thể dùng lại prompt cache đã warm. Tên chỉ ổn định trong phạm vi conversation và mất sau restart/compaction, nên sau restart phải dùng ID (đọc từ `agent-*.meta.json`).

Fork là biến thể ngược lại: inherit **toàn bộ** system prompt, tool, model và message history của cha, chỉ tool call của nó bị giữ riêng. Vì system prompt và tool definitions giống hệt, request đầu của fork tái dùng prompt cache của cha. Fork không spawn được fork. Bật/tắt bằng `/subtask` (thủ công) và `CLAUDE_CODE_FORK_SUBAGENT` (Claude tự fork).

### 3.4 Context nạp lúc khởi động

Subagent không-fork khởi động với: system prompt riêng của nó (không phải system prompt của Claude Code), delegation prompt, toàn bộ hierarchy CLAUDE.md (trừ `Explore`/`Plan`/`omitClaudeMd`), snapshot git status, skill preload, và sibling roster nếu có `SendMessage`. Không nhận: lịch sử hội thoại, output style, auto memory. Context window do model của chính subagent quyết định.

### 3.5 Transcript, compaction, lưu trữ

- Transcript ghi riêng từng subagent, không bị ảnh hưởng khi main conversation compact.
- Subagent tự compact theo context window của nó; `compact_boundary` được ghi vào transcript với `preTokens`.
- Transcript bị xoá theo `cleanupPeriodDays` (mặc định 30 ngày).

## 4. Cái gì thực sự là process con

| Thành phần | Process | Ghi chú |
| :- | :- | :- |
| Bash tool | Một process **mỗi lệnh** | Không có shell thường trú. `cd` carry-over chỉ ở main session; env không persist (`CLAUDE_ENV_FILE` để bù) |
| Hook dạng `command` | Một process mỗi lần event | Hook cũng có thể là HTTP, MCP tool, LLM prompt hoặc subagent. Có `SubagentStart`/`SubagentStop` |
| MCP server stdio | Process thường trú suốt session | Quan sát trực tiếp bên dưới |
| Language server (LSP) | Binary riêng do plugin code-intelligence quản lý | Không có plugin thì LSP tool không active |
| Monitor tool | Lệnh shell, cùng ràng buộc working-directory như Bash | |
| Background session | Một process `claude` dưới supervisor | Supervisor restart process nếu chết; session idle ~1h bị stop để giải phóng tài nguyên |
| Teammate split-pane | Một process `claude` trong pane | Cần tmux hoặc iTerm2; `teammateMode` chọn `in-process`/`tmux`/`iterm2`/`auto` |

Quan sát trực tiếp: một lần chạy `claude -p` thoát ngay vì lỗi API vẫn kịp sinh **7 process con** trong ~1 giây, gồm hook runner (`/bin/sh -c .../session-heartbeat.cjs`), hai `sh`, và ba MCP server (`npm exec @upstash/context7-mcp`, một `node`, `python3 .../notebooklm-mcp`). Nghĩa là chi phí process của Claude Code đến từ tool/MCP/hook, không đến từ subagent.

Supervisor được xác nhận qua log local:

```text
~/.claude/daemon.log
[bg] bg: control socket bound at /tmp/cc-daemon-1000/.../control.sock
[bg] bg spawned 469705b6 (slash)
[bg] spawn spare host pid=728165
[supervisor] shutting down (cause=signal, uptime=1673s, leases=2, live_workers=2)
```

## 5. Chi phí và cạm bẫy

- Mỗi subagent gửi request riêng, tính vào **cùng** usage limit của tài khoản; "tiết kiệm context" không đồng nghĩa "tiết kiệm token".
- `description` của mọi subagent (trừ built-in) nằm thường trú trong context; vượt 15.000 token thì Claude Code cảnh báo lúc khởi động nhưng vẫn nạp hết.
- Delegation không miễn phí: main session vẫn phải viết prompt mô tả đủ để subagent làm việc, rồi đọc bản tóm tắt trả về. Việc chỉ cần 1–2 tool call thì giao thẳng rẻ hơn.
- Background subagent thiếu nhiều built-in tool; đừng thiết kế agent dựa vào `AskUserQuestion` hay `Workflow` rồi ngạc nhiên khi nó chạy nền.
- Plugin agent bỏ qua `hooks`, `mcpServers`, `permissionMode` — đây là rào bảo mật có chủ đích, không phải bug.
- Subagent không giữ `cd` giữa các lệnh Bash; mọi đường dẫn nên tuyệt đối hoặc tính từ project root.
- `isolation: worktree` là cách đúng để cô lập thay đổi; đừng tự tạo worktree trong prompt.

## 6. Khuyến nghị cho intec-kit

1. **Ship subagent qua kit là khả thi ngay, không cần code mới.** `src/agents.ts` đã map `ResourceType = 'agent'` → `~/.claude/agents` cho target `claude`, `src/manifest.ts` chấp nhận type `agent`, và `intec new <name> --type agent` đã scaffold `agents/<name>/<name>.md` rồi tự đăng ký manifest. Việc còn lại chỉ là thêm nội dung frontmatter: template hiện tại ghi `# <name>\n\nTODO\n`, thiếu `name`/`description` nên Claude Code sẽ **không nạp** agent đó. Kit phải copy **verbatim**, không rewrite frontmatter, vì Claude Code tự parse và bỏ qua field lạ trong im lặng.
2. **Đừng thiết kế tính năng theo dõi "PID subagent".** Không tồn tại. Muốn tách process thật thì dùng `claude --bg` (supervisor) hoặc teammate pane; muốn cô lập file thì dùng `isolation: worktree`.
3. **Giữ `description` ngắn** (một câu nêu *khi nào dùng*), đẩy chi tiết vào body. Ngân sách 15k token là tổng của tất cả agent, không phải mỗi agent.
4. **Với skill dài cần cô lập context**, ưu tiên `context: fork` của Claude Code hơn là tự spawn agent trong skill.
5. Test tích hợp: sau `intec install`, mở session mới và kiểm tra agent xuất hiện trong typeahead `@agent-<name>`; nếu thư mục `agents/` được tạo lúc session đang chạy thì phải restart.

## 7. Mâu thuẫn giữa các nguồn

| Điểm | Nguồn A | Nguồn B | Xử lý |
| :- | :- | :- | :- |
| Độ sâu nesting mặc định | Docs: **3 lớp** | Phân tích source: "up to five levels deep" | Tin docs (khớp build mới); coi con số 5 là build cũ hoặc override |
| Trần tổng subagent/session | Docs: không giới hạn | Binary 2.1.326 còn `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION`; phân tích source nói mặc định 200 | Docs mô tả limit của tool `Agent`; trần 200 là cơ chế nội bộ chưa tài liệu hoá |
| Số subagent đồng thời | Docs: **20** (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, từ 2.1.217) | Bài cộng đồng 2025: 10 | Cả hai đúng ở tầng khác nhau: 10 là giới hạn tool-handler/launch, 20 là số subagent sống |
| Tên tool | Docs: `Agent` (2.1.63+) | Bài cũ và transcript cũ: `Task` | `Task(...)` vẫn là alias; code mới dùng `Agent` |
| Process model | Docs không nói "cùng process" | Phân tích source: in-process, `AsyncLocalStorage`; docs chỉ đối lập "separate Claude instance" cho teammate | Kết luận same-process, xem mục 8 |

## 8. Câu hỏi mở

- Không đo lại được trực tiếp "cùng PID" trên 2.1.326: gateway local (`ANTHROPIC_BASE_URL=http://127.0.0.1:20128/v1`) trả `400 reasoning_effort: requires a native Anthropic Messages target` khi mọi alias model trỏ về `flash[1m]`, nên không chạy được một lượt subagent thật để chụp `ps --forest`. Kết luận same-process dựa trên docs + phân tích source + artifact transcript, không dựa trên strace.
- Chưa rõ ngưỡng 200 spawn/session có hiệu lực trên 2.1.326 hay chỉ là chuỗi còn sót.
- Chưa kiểm chứng hành vi `SendMessage` xuyên session (cross-session messaging) vì tính năng này cần bật.

## Nguồn

| Nguồn | Dùng cho | Ngày |
| :- | :- | :- |
| [Create custom subagents](https://code.claude.com/docs/en/sub-agents) | Toàn bộ hành vi subagent, frontmatter, nesting, concurrency, resume, fork | cập nhật tới v2.1.314, đọc 2026-11-19 |
| [Agent tool behavior](https://code.claude.com/docs/en/tools-reference#agent-tool-behavior) | Ngữ nghĩa tool `Agent`, ánh xạ tool của subagent | 2026-11-19 |
| [Bash tool behavior](https://code.claude.com/docs/en/tools-reference#bash-tool-behavior) | Một process mỗi lệnh, phạm vi carry-over `cd` | 2026-11-19 |
| [Agent teams](https://code.claude.com/docs/en/agent-teams) | Phân biệt subagent vs teammate, in-process vs split pane | 2026-11-19 |
| [Agent view / background sessions](https://code.claude.com/docs/en/agent-view) | Supervisor, một process mỗi session, handoff khi restart | 2026-11-19 |
| [Hooks reference](https://code.claude.com/docs/en/hooks) | Hook là shell/HTTP/MCP/LLM/subagent, `SubagentStart`/`SubagentStop` | 2026-11-19 |
| [Multi-Agent Internals](https://wxw328.github.io/blog/2026-04-17-claude-code-multi-agent-internals/) | `runAgent` → `query`, sidechain loop, hai backend teammate | 2026-04-17 |
| [claude-code-internals](https://github.com/vibewatch/claude-code-internals/blob/main/docs/06-agents-automation/agents-tasks-and-subagents.md) | Queue message process-local, trần spawn, teammate in-process | repo, đọc 2026-11-19 |
| Binary 2.1.326 + artifact local | Chuỗi env var, schema `task_*`, transcript subagent, `daemon.log`, process con | đo 2026-11-19 |

## Phụ lục: lệnh kiểm chứng

```bash
B=~/.local/share/claude/versions/2.1.326
rg -a -c -F CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS "$B"   # 6
rg -a -o '.{160}subagent_type.{260}' "$B" | head -3     # schema message + task_started
jq -c 'select(.type=="assistant") | .message.content[]?
       | select(.type=="tool_use" and .name=="Agent") | .input | keys' \
   ~/.claude/projects/<project>/<session>.jsonl          # ["description","prompt","subagent_type"]
cat ~/.claude/projects/<project>/<session>/subagents/agent-*.meta.json
tail -5 ~/.claude/daemon.log
```

Quan sát process con: chạy `claude -p "hi"` và đọc `ps -eo pid,ppid,args` với `ppid` = PID của `claude`; mọi MCP server và hook đều xuất hiện ở đó.
