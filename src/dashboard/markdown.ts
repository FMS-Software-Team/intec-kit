import {
  KANBAN_COLUMNS,
  type ExtendedCapacityPayload,
  type QueuePayload,
  type TodoSummaryItem,
} from "../preview-view.js";
import { mdCell, selectTodos, type TodoQuery } from "./ax.js";
import type { Snapshot } from "./snapshot.js";

export interface MarkdownOptions extends TodoQuery {
  /** Page the Markdown answers, so a shared link reads as the page it came from. */
  title?: string;
  /** Render the rows as a table (page Markdown) instead of the one-line list (`/api/state.md`). */
  table?: boolean;
}

/** `/api/state.md` (no options) keeps its exact old shape; the page variants pass options. */
export function renderStateMarkdown(snap: Snapshot, options: MarkdownOptions = {}): string {
  const defaultModel = snap.settings.defaults.model ?? 'CHƯA CẤU HÌNH (chặn chạy agent)';
  const defaultEffort = snap.settings.defaults.effort ?? 'mặc định';
  const rows = options.filter || options.project || options.q || options.sort || options.dir
    ? selectTodos(snap.todos, options)
    : snap.todos;
  const lines = [
    options.title ? `# ${options.title}` : '# intec web snapshot',
    '',
    `- Generated: ${snap.generatedAt}`,
    `- Runner: ${snap.settings.runner}`,
    `- Default model: ${defaultModel}`,
    `- Default effort: ${defaultEffort}`,
    `- Max parallel: ${snap.settings.maxParallel}`,
    `- Projects: ${snap.projects.length}`,
    `- Todos: ${snap.todos.length}`,
  ];
  if (rows.length !== snap.todos.length || options.project || options.q || options.table) {
    const filter = options.filter ?? 'all';
    lines.push(`- Hiển thị: ${rows.length} todo (filter=${filter}${options.project ? `, project=${options.project}` : ''}${options.q ? `, q=${options.q}` : ''}, sort=${options.sort ?? 'id'} ${options.dir ?? 'desc'})`);
  }
  lines.push('', '## Todos', '');
  if (rows.length === 0) {
    lines.push(rows.length === snap.todos.length ? 'No todos in queue.' : 'Không có todo nào khớp bộ lọc này.');
  } else if (options.table) {
    lines.push('| # | Dự án | Tiêu đề | Trạng thái | Cập nhật |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const todo of rows) {
      const previewNote = todo.preview?.phase ? ` · preview:${todo.preview.phase}` : '';
      lines.push(`| ${todo.id} | ${mdCell(todo.projects.join(', '))} | ${mdCell(todo.name)} | ${todo.state}${todo.run?.phase ? ` (${todo.run.phase})` : ''}${previewNote} | ${todo.run?.lastActivity?.at ?? todo.createdAt} |`);
    }
    const withError = rows.filter((todo) => todo.error);
    if (withError.length > 0) {
      lines.push('', 'Lỗi:');
      for (const todo of withError) lines.push(`- #${todo.id}: ${todo.error}`);
    }
    // A warning did not stop the worker, so it is never listed as an error.
    const withWarning = rows.filter((todo) => todo.warning);
    if (withWarning.length > 0) {
      lines.push('', 'Cảnh báo:');
      for (const todo of withWarning) lines.push(`- #${todo.id}: ${todo.warning}`);
    }
  } else {
    for (const todo of rows) {
      const model = todo.run?.model ?? todo.runner?.model ?? todo.model ?? 'unconfigured';
      const phase = todo.run?.phase ? ` (${todo.run.phase})` : '';
      const previewNote = todo.preview?.phase ? ` | preview: ${todo.preview.phase}` : '';
      lines.push(`- #${todo.id} [${todo.state}${phase}] ${todo.name} | projects: ${todo.projects.join(', ')} | model: ${model}${previewNote}`);
      if (todo.error) lines.push(`  - error: ${todo.error}`);
      if (todo.warning) lines.push(`  - warning: ${todo.warning}`);
    }
  }
  lines.push('', '## Projects', '');
  if (snap.projects.length === 0) {
    lines.push('No registered projects.');
  } else {
    for (const project of snap.projects) {
      lines.push(`- ${project.name} (${project.role}): ${project.cwd} [cwd=${project.exists ? 'ok' : 'missing'}, orca=${project.inOrca ? 'ok' : 'missing'}]`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function renderLlmsTxt(snap: Snapshot): string {
  return [
    '# intec web',
    '',
    '> Loopback control dashboard for intec-kit per-machine projects, todo queue, and strict pi model enforcement.',
    '',
    `- Active default model: ${snap.settings.defaults.model ?? 'unconfigured (agent default)'}`,
    `- Runner: ${snap.settings.runner} (maxParallel=${snap.settings.maxParallel})`,
    '',
    '## Endpoints',
    '',
    '- [State JSON](/api/state): Current projects, todos, live runs, and settings snapshot.',
    '- [State Markdown](/api/state.md): Machine-readable Markdown snapshot of queue and settings.',
    '- [Dashboard Index Markdown](/index.md): Markdown summary of the dashboard.',
    '- [Kanban Markdown](/?view=kanban&format=md): Seven-column Kanban board in Markdown.',
    '- [Queue Markdown](/?view=queue&format=md): FIFO waiting queue and slot counters in Markdown.',
    '- [Capacity Markdown](/?view=capacity&format=md): Slice memory, disk floor, and live container metrics in Markdown.',
    '- [Model Catalogue](/api/models): Cached list of available pi models from `pi --list-models`.',
    '- [Capacity](/api/capacity): Host RAM, PSI, slice status, CPU budget, preview slots, disk, and live container stats.',
    '- [Queue](/api/queue): Global/project pause flags, slot usage, and FIFO waiting queue.',
    '- [Todos](/api/todos): Summary list of todos with preview lifecycle state, kanban column, durations, and PR metadata.',
    '',
    '## Actions',
    '',
    'Mọi action nhận `POST` và nằm sau phiên đăng nhập như mọi endpoint khác.',
    '`approve`/`cancel`/`retry` không cần body và trả `{ ok: true, item }`; `send` bắt buộc body `{ "text": "..." }` và trả `{ ok: true }` (không có `item`). Lỗi trả `400 { ok: false, error }`.',
    '',
    '- `POST /api/todos/<id>/approve` — duyệt một todo `done`, trả thêm `unlocked` (các todo vừa đủ điều kiện chạy).',
    '- `POST /api/todos/<id>/cancel` — huỷ một todo chưa đóng.',
    '- `POST /api/todos/<id>/retry` — đưa todo `failed` về `ready` và xoá run cũ cùng các con trỏ worktree. Todo `blocked` không retry được qua HTTP (chỉ nhận `failed`); dùng `intec todo unblock <id>` rồi để worker nhận lại.',
    '- `POST /api/todos/<id>/send` — giao thêm việc cho todo đã chạy, body JSON `{ "text": "..." }` (bắt buộc); server chạy `intec todo send` trong tiến trình con và trả output lỗi nguyên văn khi thất bại.',
    '- `POST /api/queue/pause` và `POST /api/queue/resume` — tạm dừng / tiếp tục hàng đợi (tuỳ chọn `{ "project": "..." }`).',
    '- `POST /api/todos/<id>/priority` — đặt độ ưu tiên `{ "priority": <number> }`.',
    '- `POST /api/todos/<id>/preview-access` — lấy thông tin đăng nhập basic auth của preview.',
    '',
    '## Events',
    '',
    '- `GET /api/events` — Server-Sent Events. Event mặc định `message` (không có `event:` riêng), mỗi khung là `data: <snapshot JSON đầy đủ>`; `retry: 2000` được gửi trước khung đầu.',
    '- Cùng stream đó phát thêm event có tên `capacity` (tối đa mỗi 5 giây) với payload của `GET /api/capacity`.',
    '- Khung đầu tiên là snapshot ngay khi kết nối; sau đó server chỉ đẩy khi snapshot đổi (poll `orca agent list` mỗi ~5 giây khi còn client).',
    '- Cần cookie phiên như mọi endpoint; đóng kết nối khi client rời đi.',
    '',
    '## Formats',
    '',
    '- `GET /api/state` — snapshot đầy đủ (shape giữ nguyên cho web).',
    '- `GET /api/state?fields=generatedAt,todos` — chỉ các trường được chọn; nhận `generatedAt, settings, projects, suggestions, todos, brokenRuns, errors, runner`.',
    '- `GET /api/state?view=todos` — `{ schemaVersion: "2", generatedAt, todos }` rút gọn: `id, name, projects, state, attention, notify.error, updatedAt`.',
    '- Nếu gửi cả `view=todos` và `fields`, `view=todos` thắng; muốn giảm payload cho một lượt duyệt nhiều todo thì gọi `?view=todos` trước rồi mới lấy `/api/todos/<id>.md` cho vài id cần đọc kỹ (mỗi lần gọi đều chạy `orca repo list` + `orca agent list`).',
    '- `GET /api/state.md` và `GET /index.md` — Markdown của toàn bộ snapshot.',
    '- `GET /api/capacity` — `{ schemaVersion: "1", generatedAt, host {totalMb, availableMb, psiSome10}, agents [{todoId, agent, model, rssMb, estimateMb, source, state}], budget {agentMemoryBudgetMb, reservedMb} }`; chỉ đọc, không lộ đường dẫn hay command line.',
    '- `GET /api/todos/<id>.md` — Markdown một todo: trạng thái, nhánh/worktree, model/effort/agent, mốc thời gian, notify, preview, handoff, lỗi; 404 khi không có todo.',
    '- `GET /api/todos/<id>` — chi tiết JSON một todo (chung serializer với `intec todo show <id> --json`).',
    '- `GET /api/todos/<id>/preview-log?round=<n>` — tail log đã redact của vòng build/test preview (<= 2 MB).',
    '- `GET /?format=md` (và `/?view=todos&format=md`) — Markdown theo đúng `filter`, `project`, `q`, `sort`, `dir` của trang; `GET /?format=json` trả `{ schemaVersion: "2", generatedAt, todos }` rút gọn cùng bộ lọc.',
    '- `GET /?view=kanban&format=md|json`, `GET /?view=queue&format=md|json`, `GET /?view=capacity&format=md|json` — Markdown hoặc JSON tương ứng với các màn hình Kanban, Queue và Capacity.',
    '',
  ].join('\n');
}

export function renderKanbanMarkdown(items: readonly TodoSummaryItem[], generatedAt: string): string {
  const lines = ['# intec web — Kanban', '', `- Generated: ${generatedAt}`, `- Total items: ${items.length}`, ''];
  for (const col of KANBAN_COLUMNS) {
    const colItems = items.filter((item) => item.kanbanColumn === col);
    lines.push(`## ${col} (${colItems.length})`, '');
    if (colItems.length === 0) {
      lines.push('- (trống)', '');
      continue;
    }
    for (const item of colItems) {
      const round = item.round > 0 ? ` · ${item.round}/${item.maxTestRounds}` : '';
      const preview = item.previewUrl ? ` · ${item.previewUrl}` : '';
      const badge = item.dbState === 'shared' ? ' · dữ liệu test, không phải môi trường thật' : '';
      lines.push(`- #${item.id} [${item.lifecycleState}${round}] ${mdCell(item.title)} (${item.projects.join(', ') || '-'})${preview}${badge}`);
      if (item.blockedReason) lines.push(`  - blocked: ${item.blockedReason}`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

export function renderQueueMarkdown(queue: QueuePayload): string {
  const lines = [
    '# intec web — Hàng đợi',
    '',
    `- Generated: ${queue.generatedAt}`,
    `- Global paused: ${queue.paused.global ? 'yes' : 'no'}`,
    `- Project paused: ${queue.paused.projects.length > 0 ? queue.paused.projects.join(', ') : 'none'}`,
    `- Worker slots: ${queue.slots.workerUsed}/${queue.slots.workerTotal}`,
    `- Preview build slots: ${queue.slots.previewBuildUsed}/${queue.slots.previewBuildTotal}`,
    `- Running previews: ${queue.slots.runningPreviewsUsed}/${queue.slots.maxRunningPreviews}`,
    `- CPU budget: ${queue.slots.cpuBudgetUsed}/${queue.slots.cpuBudgetTotal}`,
    '',
    '## Waiting Queue',
    '',
  ];
  if (queue.queue.length === 0) {
    lines.push('No queued todos waiting for slots.');
  } else {
    lines.push('| Pos | # | Dự án | Tiêu đề | Lý do chờ | Độ ưu tiên | ETA | Chờ từ |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const entry of queue.queue) {
      const eta = entry.etaSec !== null ? `${entry.etaSec}s` : '—';
      lines.push(`| ${entry.position} | #${entry.id} | ${mdCell(entry.project || '-')} | ${mdCell(entry.title)} | ${entry.waitType} | ${entry.priority} | ${eta} | ${entry.waitingSince} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatMbFromBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return 'n/a';
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function renderCapacityMarkdown(capacity: ExtendedCapacityPayload): string {
  const sliceCur = formatMbFromBytes(capacity.slice.memoryCurrentBytes);
  const sliceMax = formatMbFromBytes(capacity.slice.memoryMaxBytes);
  const lines = [
    '# intec web — Tài nguyên & Capacity',
    '',
    `- Generated: ${capacity.generatedAt}`,
    `- Host RAM: ${capacity.host.availableMb}/${capacity.host.totalMb} MB free (PSI some10=${capacity.host.psiSome10})`,
    `- Slice: ${capacity.slice.name} (${capacity.slice.status}, warn=${capacity.slice.warnLevel}, RAM=${sliceCur} / ${sliceMax})`,
    `- CPU budget: ${capacity.cpuBudget.used}/${capacity.cpuBudget.total}`,
    `- Slots: worker ${capacity.slots.worker.used}/${capacity.slots.worker.total}, build ${capacity.slots.previewBuild.used}/${capacity.slots.previewBuild.total}, tester ${capacity.slots.tester.used}, previews ${capacity.slots.runningPreviews.used}/${capacity.slots.runningPreviews.total}`,
    `- Disk: root=${capacity.disk.dockerRootDir ?? 'n/a'}, free=${capacity.disk.freeGb ?? 'n/a'} GB, cache=${capacity.disk.buildCacheGb ?? 'n/a'} GB, floor=${capacity.disk.floorGb} GB`,
    '',
    '## Preview Containers',
    '',
  ];
  if (capacity.containers.length === 0) {
    lines.push('No live preview containers tracked.');
  } else {
    lines.push('| Todo | Name | Warn | Mem | CPU | Disk delta |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const c of capacity.containers) {
      const mem = c.latest
        ? `${formatMbFromBytes(c.latest.memoryBytes)} / ${formatMbFromBytes(c.latest.memoryLimitBytes)}`
        : 'n/a';
      const cpu = c.latest ? `${c.latest.cpuPct}%` : 'n/a';
      const delta = c.latest ? formatMbFromBytes(c.latest.diskDeltaBytes) : 'n/a';
      lines.push(`| #${c.todoId} | ${mdCell(c.containerName)} | ${c.warnLevel} | ${mem} | ${cpu} | ${delta} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}
