import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_RUNNERS, approveTodo, cancelTodo, findAgent, listAgents, loadTodos, normalizeOptional,
  resolveReviewer, resolveRunner, resolveTimer, retryTodo, updateQueueSettings,
  TIMER_INTERVAL_MAX, TIMER_INTERVAL_MIN,
  type AgentRow, type ReviewConfig, type TimerPatch, type TodoDefaults, type TodoItem, type TodoQueue,
} from '../todos.js';
import {
  listOrcaRepos, loadRegistry, orcaCommand, type OrcaRepo, type OrcaRun,
} from '../projects.js';
import {
  connectionView, httpCoolifyAdapter, loadCoolifyConnection, parseCoolifyWebhook, recordCoolifyEvent,
  saveCoolifyConnection, webhookTokenMatches,
} from '../coolify.js';
import { clearRun, listRuns, isStale, minutesSince, type RunState } from './runs.js';
import { loadModels, type ModelCache, type ModelRun } from './models.js';
import {
  addProjectFromOrca, addProjectFromPath, orcaSuggestions, projectViews, removeProject,
  type GitRun, type ProjectSuggestion, type ProjectView,
} from './projects-api.js';
import {
  SESSION_COOKIE, SESSION_TTL_MS, createLoginLimiter, issueSession, loadAuth, parseCookies,
  sessionCookie, verifyPassword, verifySession, type LoginLimiter,
} from './auth.js';
import {
  normalizeAuthority, normalizePublicHosts, publicHostAllowedIn,
} from './authority.js';
import {
  CONTROL_HEADER, CONTROL_SHUTDOWN_PATH, HEALTH_PATH, clearWebState, isLoopback, probeHost,
  webLogPath, writeWebState, type WebMode, type WebState,
} from './daemon.js';
import { startTodoRunner, runTodoSend, type TodoRunnerSettings, type TodoSendSettings } from './runner.js';
import { describePortInUse as describePortInUseImpl, portOwner as portOwnerImpl } from './ports.js';
import { SseClient, responseSink } from './sse.js';
import {
  mdCell, parseFields, pickStateFields, readTodoQuery, renderTodoMarkdown, selectTodos, slimTodo,
  STATE_FIELDS, type TodoQuery,
} from './ax.js';

/**
 * `intec web`: a dashboard over the per-machine project registry and todo queue.
 * No framework and no dependency: `node:http` serves the built frontend, a password
 * gates the session cookie, and every request is checked against the bound address.
 */

export const DEFAULT_PORT = 4317;
export const DEFAULT_HOST = '127.0.0.1';
export const POLL_MS = 5000;
const MAX_BODY_BYTES = 1024 * 1024;
/** The one unauthenticated write route: Coolify's deployment webhook (R5/D6). */
export const COOLIFY_HOOK_PREFIX = '/hooks/coolify/';
export const COOLIFY_HOOK_MAX_BYTES = 64 * 1024;
export const COOLIFY_HOOK_RATE_PER_MIN = 120;

/** Back-compat re-exports; the implementations live in ports.ts. */
export { describePortInUse, portOwner };

export type Log = (line: string) => void;

export interface StreamWiring {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  /** Session token the stream was opened with; re-checked before every broadcast. */
  session: string;
  clients: Set<SseClient>;
  startPolling: () => void;
  stopPolling: () => void;
  log: Log;
  /** Text of the frame a fresh stream opens with, plus the change key it represents. */
  openingFrame: () => { key: string; text: string };
  /** Called once the opening frame was written; lets the caller record it as delivered. */
  onOpened?: (key: string, client: SseClient) => void;
}

/**
 * The `/api/events` wiring: register a client, send its opening frame, and make the drop hook the
 * one place that removes the client and stops the timers when nobody is left. Exported so this
 * release path — the one that frees the memory of a stuck socket — can be tested without a socket.
 */
export function attachStream(wiring: StreamWiring): SseClient {
  const { req, res, clients, log } = wiring;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  let client: SseClient | null = null;
  client = new SseClient(responseSink(res), {
    session: wiring.session,
    onDrop: (reason) => {
      // A quiet drop would look like a browser bug; say why the stream ended.
      if (reason === 'slow') log('sse: ngắt client đọc chậm — bộ đệm SSE vượt ngưỡng');
      if (client) clients.delete(client);
      if (clients.size === 0) wiring.stopPolling();
    },
  });
  const opened = client;
  clients.add(opened);
  wiring.startPolling();
  // A write error is the socket dying, not a reason to crash the process.
  res.on('error', () => opened.close('error'));
  try {
    const frame = wiring.openingFrame();
    opened.send(frame.text);
    wiring.onOpened?.(frame.key, opened);
  } catch (e) {
    log(`snapshot failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  req.on('close', () => opened.close('closed'));
  return opened;
}

function withPort(address: string, port: number): string {
  const clean = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  return clean.includes(':') ? `[${clean}]:${port}` : `${clean}:${port}`;
}

/** `127.0.0.1:<port>`, `localhost:<port>` and `[::1]:<port>` always pass. */
export function loopbackAuthorities(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
}

/** True when the socket peers with this machine, including the IPv4-mapped form. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.trim().toLowerCase();
  return value === '::1' || value === '::ffff:127.0.0.1' || value.startsWith('127.');
}

/** A tunnel or reverse proxy always names the client; a local call never does. */
export function isProxyForwarded(req: http.IncomingMessage): boolean {
  return Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers.forwarded);
}

function localAddresses(): string[] {
  const out: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry.internal) out.push(entry.address);
    }
  }
  return out;
}

export interface AuthorityOptions {
  host: string;
  port: number;
  /** Injected in tests so the allowlist does not depend on the machine running them. */
  addresses?: string[];
  hostname?: string;
}

/**
 * The local Host allowlist follows the bind address: loopback names, then the concrete LAN
 * address, or every local address plus the machine name for a wildcard bind. A tunnel or
 * reverse proxy adds its own authorities through `--public-host`, kept in a separate set so
 * the two can never widen each other.
 */
export function allowedAuthorities(options: AuthorityOptions): Set<string> {
  const { host, port } = options;
  const allowed = new Set(loopbackAuthorities(port));
  const bind = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const wildcard = bind === '0.0.0.0' || bind === '::' || bind === '*' || bind === '';
  // Binding loopback keeps the strict list: a machine name there only invites rebinding.
  if (isLoopback(bind)) return allowed;
  if (!wildcard) {
    allowed.add(normalizeAuthority(withPort(bind, port)));
    return allowed;
  }
  for (const address of options.addresses ?? localAddresses()) {
    allowed.add(normalizeAuthority(withPort(address, port)));
  }
  const name = (options.hostname ?? os.hostname()).trim().toLowerCase();
  if (name) {
    allowed.add(`${name}:${port}`);
    allowed.add(`${name}.local:${port}`);
  }
  return allowed;
}

/** A DNS-rebinding request carries a foreign Host, so only authorities we own pass. */
export function hostAllowedIn(allowed: Set<string>, hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return allowed.has(normalizeAuthority(hostHeader));
}

export function hostAllowed(hostHeader: string | undefined, port: number): boolean {
  return hostAllowedIn(new Set(loopbackAuthorities(port)), hostHeader);
}

/**
 * A cross-site POST carries its own Origin; a missing Origin (curl, tests) is fine.
 * `https:` belongs to a public authority and `http:` to a local one, so a public host cannot
 * be posted to over plain http and a loopback address cannot pretend to be https.
 */
export function originAllowedIn(
  allowed: Set<string>,
  originHeader: string | undefined,
  publicAllowed?: Set<string>,
): boolean {
  if (!originHeader) return true;
  let parsed: URL;
  try {
    parsed = new URL(originHeader.trim());
  } catch {
    return false;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return false;
  if (parsed.protocol === 'https:') {
    return publicAllowed ? publicHostAllowedIn(publicAllowed, parsed.host) : false;
  }
  if (parsed.protocol !== 'http:') return false;
  return hostAllowedIn(allowed, parsed.host);
}

/** A Host is acceptable when either allowlist owns it, each through its own canonical form. */
export function hostAllowedFor(
  allowed: Set<string>,
  publicAllowed: Set<string> | undefined,
  hostHeader: string | undefined,
): boolean {
  if (hostAllowedIn(allowed, hostHeader)) return true;
  return publicAllowed ? publicHostAllowedIn(publicAllowed, hostHeader) : false;
}

export function originAllowed(originHeader: string | undefined, port: number): boolean {
  return originAllowedIn(new Set(loopbackAuthorities(port)), originHeader);
}

export interface AuthorizeInput {
  method: string;
  host: string | undefined;
  origin: string | undefined;
  /** Raw `Cookie` header. */
  cookie: string | undefined;
  /** Secret from `web.json`; null when no password was ever set. */
  secret: string | null;
  allowed: Set<string>;
  /** Authorities a tunnel forwards for; absent keeps the loopback-only behaviour. */
  publicAllowed?: Set<string>;
  now?: number;
}

export interface AuthorizeResult {
  ok: boolean;
  status: number;
  reason: string;
}

/** Host first, then Origin, then the signed session cookie. */
export function authorize(input: AuthorizeInput): AuthorizeResult {
  if (!hostAllowedFor(input.allowed, input.publicAllowed, input.host)) {
    return { ok: false, status: 403, reason: `host "${input.host ?? ''}" không phải địa chỉ intec web bind` };
  }
  if (input.method !== 'GET' && input.method !== 'HEAD'
    && !originAllowedIn(input.allowed, input.origin, input.publicAllowed)) {
    return { ok: false, status: 403, reason: `origin "${input.origin ?? ''}" không phải dashboard này` };
  }
  if (!input.secret) {
    return { ok: false, status: 401, reason: 'intec web chưa đặt mật khẩu: chạy `intec web passwd`' };
  }
  const session = parseCookies(input.cookie)[SESSION_COOKIE];
  if (!session) return { ok: false, status: 401, reason: 'cần đăng nhập: mở /login' };
  if (!verifySession(input.secret, session, input.now)) {
    return { ok: false, status: 401, reason: 'phiên không hợp lệ hoặc đã hết hạn: đăng nhập lại ở /login' };
  }
  return { ok: true, status: 200, reason: '' };
}

/** Only the fields the browser actually sent are patched, so a partial save keeps the rest. */
export type DefaultsPatch = Partial<Pick<TodoDefaults, 'agent' | 'model' | 'effort' | 'notifyThread'>> & {
  /** `null` removes the review block from the queue defaults. */
  review?: ReviewConfig | null;
};

export function settingsPatch(body: JsonBody): { maxParallel?: number; defaults?: DefaultsPatch; timer?: TimerPatch | null } {
  const patch: { maxParallel?: number; defaults?: DefaultsPatch; timer?: TimerPatch | null } = {};
  if (typeof body.maxParallel === 'number') patch.maxParallel = body.maxParallel;
  // Absent stays absent: an unrelated save must not clear a schedule the caller never named.
  const timer = timerPatch(body.timer);
  if (timer !== undefined) patch.timer = timer;
  const raw = body.defaults;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return patch;
  const defaults = raw as Record<string, unknown>;
  const next: DefaultsPatch = {};
  if (typeof defaults.agent === 'string') next.agent = defaults.agent;
  if (defaults.model === null || typeof defaults.model === 'string') {
    next.model = normalizeOptional(defaults.model);
  }
  if (defaults.effort === null || typeof defaults.effort === 'string') {
    next.effort = normalizeOptional(defaults.effort);
  }
  if (defaults.notifyThread === null || typeof defaults.notifyThread === 'string') {
    next.notifyThread = normalizeOptional(defaults.notifyThread);
  }
  if (defaults.review === null) {
    next.review = null;
  } else if (defaults.review && typeof defaults.review === 'object' && !Array.isArray(defaults.review)) {
    const review = defaults.review as Record<string, unknown>;
    const reviewPatch: ReviewConfig = {};
    if (typeof review.enabled === 'boolean') reviewPatch.enabled = review.enabled;
    if (typeof review.rounds === 'number') reviewPatch.rounds = review.rounds;
    if (typeof review.agent === 'string') reviewPatch.agent = review.agent;
    if (review.model === null || typeof review.model === 'string') reviewPatch.model = normalizeOptional(review.model);
    if (review.effort === null || typeof review.effort === 'string') reviewPatch.effort = normalizeOptional(review.effort);
    next.review = reviewPatch;
  }
  patch.defaults = next;
  return patch;
}

/**
 * The browser sends only the fields it edits; `timer: null` removes the block and
 * `timer.intervalSeconds: null` clears that one field. Range and shape are validated by
 * `updateQueueSettings`, which owns the messages the CLI prints too.
 */
function timerPatch(raw: unknown): TimerPatch | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('timer must be an object or null');
  const timer = raw as Record<string, unknown>;
  const patch: TimerPatch = {};
  if ('intervalSeconds' in timer) {
    const value = timer.intervalSeconds;
    if (value !== null && typeof value !== 'number') {
      throw new Error(`timer.intervalSeconds must be an integer between ${TIMER_INTERVAL_MIN} and ${TIMER_INTERVAL_MAX} seconds`);
    }
    patch.intervalSeconds = value;
  }
  if ('window' in timer) {
    const value = timer.window;
    if (value !== null && typeof value !== 'string') {
      throw new Error('timer.window must be "HH:MM-HH:MM" (for example "08:00-18:00")');
    }
    patch.window = value;
  }
  return patch;
}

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
  const review = snap.settings.defaults.review;
  const reviewLine = review?.enabled
    ? `on (${review.rounds ?? 4} rounds, agent ${review.agent ?? snap.settings.defaults.agent})`
    : 'off';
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
    `- Review: ${reviewLine}`,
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
    lines.push('| # | Dự án | Tiêu đề | Trạng thái | Review | Cập nhật |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const todo of rows) {
      const review = todo.review?.state ?? '-';
      lines.push(`| ${todo.id} | ${mdCell(todo.projects.join(', '))} | ${mdCell(todo.name)} | ${todo.state}${todo.run?.phase ? ` (${todo.run.phase})` : ''} | ${review} | ${todo.run?.lastActivity?.at ?? todo.createdAt} |`);
    }
    const withError = rows.filter((todo) => todo.error);
    if (withError.length > 0) {
      lines.push('', 'Lỗi:');
      for (const todo of withError) lines.push(`- #${todo.id}: ${todo.error}`);
    }
  } else {
    for (const todo of rows) {
      const model = todo.run?.model ?? todo.runner?.model ?? todo.model ?? 'unconfigured';
      const phase = todo.run?.phase ? ` (${todo.run.phase})` : '';
      lines.push(`- #${todo.id} [${todo.state}${phase}] ${todo.name} | projects: ${todo.projects.join(', ')} | model: ${model}`);
      if (todo.error) lines.push(`  - error: ${todo.error}`);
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
    `- Active default model: ${snap.settings.defaults.model ?? 'unconfigured (agent spawn blocked)'}`,
    `- Runner: ${snap.settings.runner} (maxParallel=${snap.settings.maxParallel})`,
    '',
    '## Endpoints',
    '',
    '- [State JSON](/api/state): Current projects, todos, live runs, and settings snapshot.',
    '- [State Markdown](/api/state.md): Machine-readable Markdown snapshot of queue and settings.',
    '- [Dashboard Index Markdown](/index.md): Markdown summary of the dashboard.',
    '- [Model Catalogue](/api/models): Cached list of available pi models from `pi --list-models`.',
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
    '',
    '## Events',
    '',
    '- `GET /api/events` — Server-Sent Events. Event mặc định `message` (không có `event:` riêng), mỗi khung là `data: <snapshot JSON đầy đủ>`; `retry: 2000` được gửi trước khung đầu.',
    '- Khung đầu tiên là snapshot ngay khi kết nối; sau đó server chỉ đẩy khi snapshot đổi (poll `orca agent list` mỗi ~5 giây khi còn client).',
    '- Cần cookie phiên như mọi endpoint; đóng kết nối khi client rời đi.',
    '',
    '## Formats',
    '',
    '- `GET /api/state` — snapshot đầy đủ (shape giữ nguyên cho web).',
    '- `GET /api/state?fields=generatedAt,todos` — chỉ các trường được chọn; nhận `generatedAt, settings, projects, suggestions, todos, brokenRuns, errors, runner`.',
    '- `GET /api/state?view=todos` — `{ generatedAt, todos }` rút gọn: `id, name, projects, state, attention, review.state, notify.error, updatedAt`.',
    '- Nếu gửi cả `view=todos` và `fields`, `view=todos` thắng; muốn giảm payload cho một lượt duyệt nhiều todo thì gọi `?view=todos` trước rồi mới lấy `/api/todos/<id>.md` cho vài id cần đọc kỹ (mỗi lần gọi đều chạy `orca repo list` + `orca agent list`).',
    '- `GET /api/state.md` và `GET /index.md` — Markdown của toàn bộ snapshot.',
    '- `GET /api/todos/<id>.md` — Markdown một todo: trạng thái, nhánh/worktree, model/effort/agent, mốc thời gian, notify, review (mail), handoff, lỗi; 404 khi không có todo.',
    '- `GET /?format=md` (và `/?view=todos&format=md`) — Markdown theo đúng `filter`, `project`, `q`, `sort`, `dir` của trang; `GET /?format=json` trả `{ generatedAt, todos }` rút gọn cùng bộ lọc.',
    '',
  ].join('\n');
}

export interface SettingsSnapshot {
  maxParallel: number;
  defaults: {
    agent: string;
    model: string | null;
    effort: string | null;
    notifyThread?: string | null;
    review?: ReviewConfig;
  };
  /** Effective dispatch schedule: seconds between passes, and the window (`null` = 24/7). */
  timer: { intervalSeconds: number; window: string | null };
  runner: string;
  allowedRunners: readonly string[];
}

export interface TodoView extends TodoItem {
  /** The worker's run record; a reviewer writes its own file and never this one. */
  run: RunState | null;
  /** The reviewer record of the latest attempt, labelled by role and attempt. */
  reviewRun: RunState | null;
  /** Models the next dispatch and the next review would use right now. */
  runner: { agent: string; model: string | null; effort: string | null };
  reviewer: { agent: string; model: string | null; effort: string | null };
  /** True when a working run went quiet for longer than the stale window. */
  stale: boolean;
  staleMinutes: number | null;
  agentState: string | null;
}

export interface Snapshot {
  generatedAt: string;
  settings: SettingsSnapshot;
  projects: ProjectView[];
  suggestions: ProjectSuggestion[];
  todos: TodoView[];
  brokenRuns: { file: string; error: string }[];
  errors: { orca?: string; queue?: string };
}

export interface ServerOptions {
  home: string;
  /** Directory holding the built frontend (`dist/web`). */
  webRoot: string;
  port?: number;
  cmd?: string;
  run?: OrcaRun;
  piCommand?: string;
  modelRun?: ModelRun;
  git?: GitRun;
  pollMs?: number;
  now?: () => number;
  log?: Log;
  /** Bind address; loopback by default, a LAN address with `--host`. */
  host?: string;
  /** How this process was started; recorded in the state file for `intec web status`. */
  mode?: WebMode;
  /** Test seam: pin the control key instead of generating one. */
  controlKey?: string;
  /** Test seam for the Host allowlist. */
  addresses?: string[];
  hostname?: string;
  /** Extra authorities a tunnel or reverse proxy forwards for (`intec.example.com`). */
  publicHosts?: string[];
  /** Test seam for the SSE keepalive beat (default 20 seconds). */
  sseHeartbeatMs?: number;
  loginLimiter?: LoginLimiter;
  /**
   * The queue dispatcher that runs beside the server (`intec todo run` every 90s, or the
   * queue's own `timer`). Absent keeps the server HTTP-only; `intec web` always passes settings.
   */
  todoRunner?: TodoRunnerSettings | false;
  /** Test seam for the `intec todo send` child; absent spawns the real CLI. */
  todoSend?: TodoSendSettings;
}

export interface WebServerHandle {
  port: number;
  host: string;
  url: string;
  state: WebState;
  /** Current snapshot without asking the browser. */
  snapshot(): Snapshot;
  close(): Promise<void>;
  /** Resolves once close() finished, whichever path asked for it. */
  closed: Promise<void>;
}

/** A request body is always a JSON object; anything else is a client bug, not a value to inspect. */
export type JsonBody = { readonly [key: string]: unknown };

export function safeJsonParse(text: string): JsonBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('request body must be JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object');
  }
  return parsed as JsonBody;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** Every static response carries them: the app must never be framed, sniffed or indexed. */
const STATIC_SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
};

const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const MISSING_WEB = `<!doctype html><meta charset="utf-8"><title>intec web</title>
<body style="font:14px system-ui;padding:2rem;background:#0b0b0d;color:#e5e5e5">
<h1>Frontend not built</h1>
<p><code>dist/web</code> is missing. Run <code>npm run build</code> in the intec-kit repo, then reload.</p>
</body>`;

function portOwner(port: number): string | null {
  return portOwnerImpl(port);
}

function describePortInUse(port: number): string {
  return describePortInUseImpl(port);
}

export async function startWebServer(options: ServerOptions): Promise<WebServerHandle> {
  const requestedPort = options.port ?? DEFAULT_PORT;
  const host = options.host ?? '127.0.0.1';
  // Port 0 asks the OS for a free port (tests); every Host check then uses the bound one.
  let port = requestedPort;
  const cmd = options.cmd ?? orcaCommand();
  const run = options.run;
  const log = options.log ?? (() => {});
  const pollMs = options.pollMs ?? POLL_MS;
  const now = options.now ?? (() => Date.now());
  const mode: WebMode = options.mode ?? modeFromEnv();
  const controlKey = options.controlKey ?? crypto.randomBytes(24).toString('base64url');
  const limiter: LoginLimiter = options.loginLimiter ?? createLoginLimiter();
  const startedAt = new Date().toISOString();
  const publicHosts = normalizePublicHosts(options.publicHosts ?? []);
  const publicAllowed = new Set(publicHosts);
  const heartbeatMs = options.sseHeartbeatMs ?? 20_000;
  let localAllowed = allowedAuthorities({ host, port, addresses: options.addresses, hostname: options.hostname });
  let closing = false;
  let markClosed = (): void => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  // A stream is only as good as the session that opened it, so the token stays beside it.
  const clients = new Set<SseClient>();
  let cachedRepos: OrcaRepo[] = [];
  let lastSerialized = '';
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const hostAllowedNow = (hostHeader: string | undefined): boolean =>
    hostAllowedFor(localAllowed, publicAllowed, hostHeader);

  /**
   * Local-only endpoints stay local even when a proxy rewrites `Host` to 127.0.0.1, so a
   * forwarded request is never treated as a loopback one.
   */
  const isLocalRequest = (req: http.IncomingMessage): boolean =>
    !isProxyForwarded(req) && hostAllowedIn(localAllowed, req.headers.host);

  /** A browser on the public host, or a TLS-terminating proxy on loopback, gets a Secure cookie. */
  function secureLogin(req: http.IncomingMessage): boolean {
    if (publicHostAllowedIn(publicAllowed, req.headers.host)) return true;
    if (!isProxyForwarded(req) || !isLoopbackAddress(req.socket.remoteAddress)) return false;
    const proto = req.headers['x-forwarded-proto'];
    const value = Array.isArray(proto) ? proto[0] : proto;
    return typeof value === 'string' && value.split(',')[0].trim().toLowerCase().startsWith('https');
  }

  function snapshot(): Snapshot {
    const errors: Snapshot['errors'] = {};
    let repos: OrcaRepo[] = [];
    let agents: AgentRow[] = [];
    try {
      repos = listOrcaRepos(cmd, run);
      cachedRepos = repos;
    } catch (e) {
      repos = cachedRepos;
      errors.orca = e instanceof Error ? e.message : String(e);
    }
    try {
      agents = listAgents(cmd, run);
    } catch (e) {
      errors.orca = errors.orca ?? (e instanceof Error ? e.message : String(e));
    }
    let queue: TodoQueue | null = null;
    try {
      queue = loadTodos(options.home);
    } catch (e) {
      errors.queue = e instanceof Error ? e.message : String(e);
    }
    const { runs, reviewRuns, broken } = listRuns(options.home);
    const runById = new Map(runs.map((r) => [r.todoId, r]));
    // Only the newest attempt is shown; an older reviewer record is history, not current state.
    const reviewRunById = new Map<number, RunState>();
    for (const run of reviewRuns) {
      const current = reviewRunById.get(run.todoId);
      if (!current || (run.attempt ?? 0) > (current.attempt ?? 0)) reviewRunById.set(run.todoId, run);
    }
    const settings: SettingsSnapshot = {
      maxParallel: queue?.maxParallel ?? 2,
      defaults: queue?.defaults ?? { agent: 'pi', model: null, effort: null },
      timer: resolveTimer(queue?.timer),
      runner: 'pi',
      allowedRunners: ALLOWED_RUNNERS,
    };
    const reg = loadRegistry(options.home);
    const todos: TodoView[] = (queue?.items ?? []).map((item) => {
      const run = runById.get(item.id) ?? null;
      const agent = item.worktreePath ? findAgent(agents, item.worktreePath) : undefined;
      const last = run?.lastActivity?.at ?? null;
      return {
        ...item,
        run,
        reviewRun: reviewRunById.get(item.id) ?? null,
        runner: resolveRunner(reg, item, queue ?? { defaults: undefined }),
        reviewer: resolveReviewer(reg, item, queue ?? { defaults: undefined }),
        stale: run ? isStale(run, now()) : false,
        staleMinutes: last ? Math.round(minutesSince(last, now())) : null,
        agentState: agent?.state ?? null,
      };
    });
    return {
      generatedAt: new Date(now()).toISOString(),
      settings,
      projects: projectViews(reg, repos, options.home),
      suggestions: orcaSuggestions(reg, repos),
      todos,
      brokenRuns: broken,
      errors,
    };
  }

  /**
   * The frame text and the data it carries. `generatedAt` is minted on every call, so it must
   * stay out of the change key; splicing it back in keeps the wire shape without serializing
   * the whole snapshot twice.
   */
  function snapshotFrame(snap: Snapshot): { key: string; payload: string } {
    const data = JSON.stringify({ ...snap, generatedAt: undefined });
    return {
      key: data,
      payload: `{"generatedAt":${JSON.stringify(snap.generatedAt)},${data.slice(1)}`,
    };
  }

  /** Every frame goes through the per-client buffer, so a stuck socket cannot grow the heap. */
  function sendFrame(payload: string): void {
    const text = `data: ${payload}\n\n`;
    for (const client of [...clients]) client.send(text);
  }

  function broadcast(force = false): void {
    if (clients.size === 0) return;
    pruneClients(now());
    if (clients.size === 0) return;
    let frame: { key: string; payload: string };
    try {
      frame = snapshotFrame(snapshot());
    } catch (e) {
      log(`snapshot failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    // Only real data changes reach the wire; a fresh `generatedAt` on every tick is not one.
    if (!force && frame.key === lastSerialized) return;
    lastSerialized = frame.key;
    sendFrame(frame.payload);
  }

  /**
   * `intec web passwd` rotates the signing secret, so a stream opened before the change must
   * close on the next tick instead of waiting for the cookie to be checked again.
   */
  function pruneClients(at: number): void {
    if (clients.size === 0) return;
    let config: ReturnType<typeof loadAuth> = null;
    try {
      config = loadAuth(options.home);
    } catch {
      config = null;
    }
    for (const client of [...clients]) {
      if (config && verifySession(config.secret, client.session, at)) continue;
      // `close` runs the drop hook, which removes the client and stops polling when empty.
      client.close('closed');
    }
    if (clients.size === 0) stopPolling();
  }

  /** Cloudflare Tunnel cuts an idle stream near 100s, so the comment keeps it warm. */
  function heartbeat(): void {
    if (clients.size === 0) return;
    pruneClients(now());
    for (const client of [...clients]) client.keepalive(': keepalive\n\n');
  }

  function startPolling(): void {
    if (pollTimer === null) {
      pollTimer = setInterval(() => broadcast(), pollMs);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    }
    if (heartbeatTimer === null) {
      heartbeatTimer = setInterval(heartbeat, heartbeatMs);
      if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    }
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function sendText(res: http.ServerResponse, status: number, body: string, contentType: string): void {
    res.writeHead(status, {
      'content-type': contentType,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
    });
    res.end(body);
  }

  function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
  }

  /**
   * The public files a browser needs before anyone logged in. Everything else stays behind
   * the session, and the Host allowlist still decides who may ask for these.
   */
  const isPublicPath = (pathname: string): boolean =>
    pathname.startsWith('/assets/')
    || pathname.startsWith('/icons/')
    || pathname === '/favicon.ico'
    || pathname === '/favicon.svg'
    || pathname === '/apple-touch-icon.png'
    || pathname === '/manifest.webmanifest'
    || pathname === '/sw.js'
    || pathname === '/offline.html';

  /** Hashed chunks live forever; icons a day; the app shell and the worker never. */
  function staticCacheControl(requested: string): string {
    if (requested.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
    if (requested === '/manifest.webmanifest' || requested === '/offline.html') return 'no-cache';
    if (requested.startsWith('/icons/')
      || requested === '/apple-touch-icon.png'
      || requested === '/favicon.ico'
      || requested === '/favicon.svg') return 'public, max-age=86400';
    return 'no-store';
  }

  function serveStatic(res: http.ServerResponse, rel: string, spaFallback = false): void {
    const root = path.resolve(options.webRoot);
    const requested = rel.startsWith('/') ? rel : `/${rel}`;
    const target = path.resolve(root, `.${requested}`);
    const inside = path.relative(root, target);
    if (inside.startsWith('..') || path.isAbsolute(inside)) {
      res.writeHead(403, { ...STATIC_SECURITY_HEADERS, 'cache-control': 'no-store' }).end('forbidden');
      return;
    }
    const indexPath = path.join(root, 'index.html');
    // A file that is missing stays missing: only an extension-less page route is the SPA.
    const asset = requested.startsWith('/assets/') || requested.startsWith('/icons/');
    const neverFallback = asset || path.posix.extname(requested) !== '';
    let file: string | null = null;
    if (fs.existsSync(target) && fs.statSync(target).isFile()) file = target;
    else if (!neverFallback && spaFallback) file = indexPath;
    if (!file || !fs.existsSync(file)) {
      if (neverFallback || fs.existsSync(indexPath)) {
        res.writeHead(404, {
          ...STATIC_SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
        }).end('not found');
        return;
      }
      res.writeHead(200, {
        ...STATIC_SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      });
      res.end(MISSING_WEB);
      return;
    }
    const served = file === indexPath ? '/index.html' : requested;
    const headers: Record<string, string> = {
      ...STATIC_SECURITY_HEADERS,
      'content-type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': staticCacheControl(served),
    };
    if (served === '/index.html') headers['content-security-policy'] = APP_CSP;
    if (served === '/sw.js') headers['service-worker-allowed'] = '/';
    res.writeHead(200, headers);
    res.end(fs.readFileSync(file));
  }

  class BodyTooLarge extends Error {}

  /** Same shape as readText, but a public route gets its own (smaller) ceiling. */
  function readCapped(req: http.IncomingMessage, limit: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          // Keep reading to the end so the 413 can still be written; stop buffering.
          tooLarge = true;
          chunks.length = 0;
          // A runaway body is cut off instead of being streamed forever.
          if (size > limit * 8) req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) reject(new BodyTooLarge('request body is too large'));
        else resolve(Buffer.concat(chunks).toString('utf-8'));
      });
      req.on('error', reject);
    });
  }

  function readText(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error('request body is too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      req.on('error', reject);
    });
  }

  function readBody(req: http.IncomingMessage): Promise<JsonBody> {
    return readText(req).then((text) => {
      const trimmed = text.trim();
      if (!trimmed) return {};
      return safeJsonParse(trimmed);
    });
  }

  type Route = (ctx: {
    url: URL;
    req: http.IncomingMessage;
    res: http.ServerResponse;
    body: JsonBody;
  }) => void | Promise<void>;

  /** The stream route: one session-bound client, the initial frame, and cleanup on close. */
  function openEventsStream(req: http.IncomingMessage, res: http.ServerResponse): void {
    attachStream({
      req,
      res,
      session: parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? '',
      clients,
      startPolling,
      stopPolling,
      log,
      openingFrame: () => {
        const frame = snapshotFrame(snapshot());
        return { key: frame.key, text: `data: ${frame.payload}\n\n` };
      },
      // With nobody else listening this frame is the point every client has been told about, so
      // the first tick can stay quiet instead of resending the same snapshot. With other clients
      // open, the key must not move: they may still be owed a change this frame already carries.
      onOpened: (key) => {
        if (clients.size === 1) lastSerialized = key;
      },
    });
  }

  async function handlePostTodos(id: number, action: string, res: http.ServerResponse): Promise<void> {
    try {
      if (action === 'approve') {
        const { item, unlocked } = approveTodo(options.home, id);
        sendJson(res, 200, { ok: true, item, unlocked });
      } else if (action === 'cancel') {
        sendJson(res, 200, { ok: true, item: cancelTodo(options.home, id) });
      } else if (action === 'retry') {
        // A retry is a fresh launch, so the previous run state must not be shown against it.
        const item = retryTodo(options.home, id);
        clearRun(options.home, id);
        sendJson(res, 200, { ok: true, item });
      } else {
        sendJson(res, 404, { ok: false, error: `unknown todo action "${action}"` });
      }
      broadcast(true);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * The queue write, the Orca lookup and the terminal send all happen in a child process;
   * this handler only forwards the request text and reports the child's own error output.
   */
  async function handleSendTodo(id: number, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const body = await readBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) throw new Error('text is required');
      const result = await runTodoSend(options.home, id, text, options.todoSend);
      if (result.code !== 0) {
        const failure = result.output.trim() || `intec todo send exited with code ${result.code}`;
        sendJson(res, 400, { ok: false, error: failure });
        return;
      }
      sendJson(res, 200, { ok: true });
      broadcast(true);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const posts: Record<string, Route> = {
    '/api/projects': async ({ res, body }) => {
      try {
        const input = body;
        const mode = String(input.mode ?? '');
        const alias = typeof input.alias === 'string' ? input.alias : undefined;
        const role = typeof input.role === 'string' ? input.role : undefined;
        if (mode === 'orca') {
          const result = addProjectFromOrca(
            { repoId: typeof input.repoId === 'string' ? input.repoId : undefined, path: typeof input.path === 'string' ? input.path : undefined, alias, role },
            { home: options.home, repos: listOrcaRepos(cmd, run) },
          );
          sendJson(res, 200, { ok: true, ...result });
        } else if (mode === 'path') {
          if (typeof input.path !== 'string' || !input.path.trim()) throw new Error('a repository path is required');
          const result = addProjectFromPath({ path: input.path, alias, role }, {
            home: options.home, cmd, run, git: options.git,
          });
          sendJson(res, 200, { ok: true, ...result });
        } else {
          sendJson(res, 400, { ok: false, error: 'mode must be "orca" or "path"' });
        }
        broadcast(true);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    '/api/projects/remove': async ({ res, body }) => {
      try {
        const name = String(body.name ?? '');
        sendJson(res, 200, { ok: true, removed: removeProject(options.home, name) });
        broadcast(true);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    '/api/settings': async ({ res, body }) => {
      try {
        const queue = updateQueueSettings(options.home, settingsPatch(body));
        sendJson(res, 200, { ok: true, settings: queue });
        broadcast(true);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    '/api/coolify': async ({ res, body }) => {
      try {
        const current = loadCoolifyConnection(options.home).connection;
        const rawUrl = typeof body.url === 'string' ? body.url.trim() : current?.url ?? '';
        const apiToken = typeof body.apiToken === 'string' && body.apiToken.trim()
          ? body.apiToken.trim()
          : current?.apiToken ?? '';
        // An explicit empty string clears the webhook token; an absent key keeps the current one.
        let webhookToken = current?.webhookToken ?? '';
        if ('webhookToken' in body) {
          webhookToken = typeof body.webhookToken === 'string' ? body.webhookToken.trim() : '';
        }
        const tokenExpiresAt = typeof body.tokenExpiresAt === 'string' && body.tokenExpiresAt.trim()
          ? body.tokenExpiresAt.trim()
          : null;
        if (!/^https?:\/\//.test(rawUrl)) throw new Error('URL phải bắt đầu bằng http:// hoặc https://');
        if (!apiToken) throw new Error('API token không được để trống');
        saveCoolifyConnection(options.home, {
          url: rawUrl,
          apiToken,
          ...(webhookToken ? { webhookToken } : {}),
          tokenExpiresAt,
        });
        const view = connectionView(loadCoolifyConnection(options.home), now());
        sendJson(res, 200, { ok: true, ...view });
        broadcast(true);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    '/api/coolify/test': async ({ res }) => {
      const read = loadCoolifyConnection(options.home);
      if (!read.connection) {
        sendJson(res, 400, { ok: false, error: read.error ?? 'chưa cấu hình kết nối Coolify' });
        return;
      }
      try {
        const version = await httpCoolifyAdapter(read.connection).version();
        sendJson(res, 200, { ok: true, version });
      } catch (e) {
        sendJson(res, 502, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    '/api/models/refresh': async ({ res }) => {
      try {
        const cache = loadModels({ home: options.home, command: options.piCommand, run: options.modelRun, refresh: true });
        sendJson(res, 200, { ok: true, ...cache });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  /** A per-IP ceiling on the public hook; a burst of retries must not exhaust this process. */
  const hookHits = new Map<string, number[]>();
  function hookAllowed(ip: string): boolean {
    const at = now();
    const list = (hookHits.get(ip) ?? []).filter((hit) => at - hit < 60_000);
    if (list.length >= COOLIFY_HOOK_RATE_PER_MIN) {
      hookHits.set(ip, list);
      return false;
    }
    list.push(at);
    hookHits.set(ip, list);
    return true;
  }

  function knownCoolifyApps(): Set<string> {
    try {
      const registry = loadRegistry(options.home);
      return new Set((registry?.sessions ?? [])
        .map((entry) => entry.coolify?.appUuid)
        .filter((uuid): uuid is string => Boolean(uuid)));
    } catch {
      return new Set();
    }
  }

  /**
   * `POST /hooks/coolify/<token>`: the only route that skips the session. It never touches the
   * queue file, only a bounded event store that the next `todo run` consumes under its own lock.
   */
  async function handleCoolifyHook(req: http.IncomingMessage, res: http.ServerResponse, token: string): Promise<void> {
    const plain = (status: number, text: string, extra: Record<string, string> = {}): void => {
      res.writeHead(status, {
        ...STATIC_SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra,
      }).end(text);
    };
    if ((req.method ?? 'GET') !== 'POST') {
      plain(405, 'method not allowed', { allow: 'POST' });
      return;
    }
    // A wrong token and an endpoint with no token configured must be indistinguishable.
    if (!webhookTokenMatches(loadCoolifyConnection(options.home).connection?.webhookToken ?? null, token)) {
      plain(404, 'not found');
      return;
    }
    const type = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!type.startsWith('application/json')) {
      plain(415, 'unsupported media type');
      return;
    }
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (!hookAllowed(ip)) {
      plain(429, 'too many requests');
      return;
    }
    let text: string;
    try {
      text = await readCapped(req, COOLIFY_HOOK_MAX_BYTES);
    } catch (e) {
      plain(e instanceof BodyTooLarge ? 413 : 400, 'request body rejected');
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      plain(400, 'body must be JSON');
      return;
    }
    let event: ReturnType<typeof parseCoolifyWebhook>;
    try {
      event = parseCoolifyWebhook(payload);
    } catch (e) {
      plain(400, e instanceof Error ? e.message : 'unusable payload');
      return;
    }
    const known = knownCoolifyApps();
    if (event.applicationUuid && known.size > 0 && !known.has(event.applicationUuid)) {
      // An event for an application this machine does not own is ignored, and never logged with a URL.
      log(`coolify hook: bỏ qua application ${event.applicationUuid} (không có trong projects.yaml)`);
      sendJson(res, 200, { ok: true, ignored: true });
      return;
    }
    const recorded = recordCoolifyEvent(options.home, {
      applicationUuid: event.applicationUuid,
      deploymentUuid: event.deploymentUuid,
      pullRequestId: event.pullRequestId,
      status: event.status,
      commit: event.commit,
      deploymentUrl: event.deploymentUrl,
    });
    log(`coolify hook: ${event.status} deployment ${event.deploymentUuid}${recorded ? '' : ' (trùng, bỏ qua)'}`);
    // Wake the queue pass instead of waiting up to 90s; it consumes the event under its own lock.
    todoRunner?.tick();
    sendJson(res, 200, { ok: true });
  }

  async function handleLogin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // The login form is the only page a stranger can reach, so the Host is checked first.
    if (!hostAllowedNow(req.headers.host)) {
      res.writeHead(403, {
        ...STATIC_SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
      }).end('forbidden');
      return;
    }
    const ip = req.socket.remoteAddress ?? 'unknown';
    const config = loadAuth(options.home);
    if ((req.method ?? 'GET') === 'GET') {
      if (config) {
        const session = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? '';
        if (session && verifySession(config.secret, session)) {
          res.writeHead(303, { location: '/', 'cache-control': 'no-store' }).end();
          return;
        }
      }
      sendLoginPage(res, 200, { passwordSet: config !== null });
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'GET, POST', 'content-type': 'text/plain; charset=utf-8' }).end('method not allowed');
      return;
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!originAllowedIn(localAllowed, origin, publicAllowed)) {
      // A login POST is a state change; a foreign origin must not pick the session.
      sendLoginPage(res, 403, { passwordSet: config !== null, error: 'origin không phải dashboard này' });
      return;
    }
    if (!config) {
      sendLoginPage(res, 503, { passwordSet: false });
      return;
    }
    if (!limiter.allow(ip)) {
      sendLoginPage(res, 429, {
        passwordSet: true,
        error: `quá nhiều lần đăng nhập sai; thử lại sau ${limiter.retryAfterSeconds(ip)} giây`,
      });
      return;
    }
    let password: string;
    try {
      const text = await readText(req);
      const type = String(req.headers['content-type'] ?? '');
      password = type.includes('application/json')
        ? String((safeJsonParse(text) as { password?: unknown }).password ?? '')
        : new URLSearchParams(text).get('password') ?? '';
    } catch (e) {
      sendLoginPage(res, 400, { passwordSet: true, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (!verifyPassword(config, password)) {
      limiter.fail(ip);
      sendLoginPage(res, 401, { passwordSet: true, error: 'mật khẩu không đúng' });
      return;
    }
    limiter.succeed(ip);
    res.writeHead(303, {
      location: '/',
      'set-cookie': sessionCookie(issueSession(config.secret), SESSION_TTL_MS, { secure: secureLogin(req) }),
      'cache-control': 'no-store',
    });
    res.end();
  }

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${host}:${port}`);

    if (url.pathname === HEALTH_PATH) {
      // A tunnel would happily forward /healthz; it stays a loopback probe.
      if (!isLocalRequest(req)) {
        res.writeHead(403, {
          ...STATIC_SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
        }).end('forbidden');
        return;
      }
      sendJson(res, 200, { ok: true, pid: process.pid, port, host, mode, startedAt });
      return;
    }

    if (url.pathname === '/login') {
      await handleLogin(req, res);
      return;
    }

    if (url.pathname.startsWith(COOLIFY_HOOK_PREFIX)) {
      const token = decodeURIComponent(url.pathname.slice(COOLIFY_HOOK_PREFIX.length));
      await handleCoolifyHook(req, res, token);
      return;
    }

    // The control key only reaches the same user, because the state file is 0600.
    if (method === 'POST' && url.pathname === CONTROL_SHUTDOWN_PATH) {
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'chỉ nhận từ loopback' });
        return;
      }
      const key = typeof req.headers[CONTROL_HEADER] === 'string' ? req.headers[CONTROL_HEADER] : '';
      if (!sameControlKey(key, controlKey)) {
        sendJson(res, 401, { ok: false, error: 'control key sai hoặc thiếu' });
        return;
      }
      sendJson(res, 200, { ok: true, pid: process.pid });
      setTimeout(() => {
        void close();
      }, 20);
      return;
    }

    // Read per request so `intec web passwd` revokes every existing session immediately.
    const config = loadAuth(options.home);
    const auth = authorize({
      method,
      host: req.headers.host,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      cookie: req.headers.cookie,
      secret: config?.secret ?? null,
      allowed: localAllowed,
      publicAllowed,
      now: now(),
    });
    if (!auth.ok) {
      // Static assets carry no data; the page shell and every API still need a session.
      if (isPublicPath(url.pathname) && hostAllowedNow(req.headers.host)) {
        serveStatic(res, url.pathname);
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, auth.status, { ok: false, error: auth.reason });
        return;
      }
      if (method === 'GET' && auth.status === 401) {
        res.writeHead(303, { location: '/login', 'cache-control': 'no-store' }).end();
        return;
      }
      res.writeHead(auth.status, { 'content-type': 'text/plain; charset=utf-8' }).end(auth.reason);
      return;
    }

    if ((req.method ?? 'GET') === 'GET' && url.pathname === '/api/events') {
      openEventsStream(req, res);
      return;
    }

    if ((req.method ?? 'GET') === 'GET' && url.pathname === '/api/state') {
      try {
        const snap = snapshot();
        const view = url.searchParams.get('view');
        if (view === 'todos') {
          sendJson(res, 200, { generatedAt: snap.generatedAt, todos: snap.todos.map(slimTodo) });
        } else if (url.searchParams.has('fields')) {
          const fields = parseFields(url.searchParams.get('fields'));
          if (fields.length === 0) {
            sendJson(res, 400, {
              ok: false,
              error: 'fields chọn không có trường nào đúng; xem allowed',
              allowed: STATE_FIELDS,
            });
          } else {
            sendJson(res, 200, pickStateFields(snap, fields));
          }
        } else {
          sendJson(res, 200, snap);
        }
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if ((req.method ?? 'GET') === 'GET' && url.pathname === '/api/coolify') {
      const view = connectionView(loadCoolifyConnection(options.home), now());
      sendJson(res, 200, {
        ok: true,
        ...view,
        // The token itself is never returned; the URL shape lets a person paste it into Coolify.
        webhookPathTemplate: `${COOLIFY_HOOK_PREFIX}<token>`,
      });
      return;
    }

    const todoMarkdown = /^\/api\/todos\/(\d+)\.md$/.exec(url.pathname);
    if ((req.method ?? 'GET') === 'GET' && todoMarkdown) {
      try {
        const id = Number(todoMarkdown[1]);
        const todo = snapshot().todos.find((item) => item.id === id);
        if (!todo) {
          sendJson(res, 404, { ok: false, error: `todo #${id} not found` });
          return;
        }
        sendText(res, 200, renderTodoMarkdown(todo), 'text/markdown; charset=utf-8');
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if ((req.method ?? 'GET') === 'GET' && (url.pathname === '/api/state.md' || url.pathname === '/index.md')) {
      try {
        sendText(res, 200, renderStateMarkdown(snapshot()), 'text/markdown; charset=utf-8');
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if ((req.method ?? 'GET') === 'GET' && url.pathname === '/llms.txt') {
      try {
        sendText(res, 200, renderLlmsTxt(snapshot()), 'text/plain; charset=utf-8');
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if ((req.method ?? 'GET') === 'GET' && url.pathname === '/api/models') {
      const cache: ModelCache = loadModels({
        home: options.home, command: options.piCommand, run: options.modelRun,
        refresh: url.searchParams.get('refresh') === '1',
      });
      sendJson(res, 200, cache);
      return;
    }

    const todoAction = /^\/api\/todos\/(\d+)\/(approve|cancel|retry|send)$/.exec(url.pathname);
    if (req.method === 'POST' && todoAction) {
      const id = Number(todoAction[1]);
      if (todoAction[2] === 'send') void handleSendTodo(id, req, res);
      else void handlePostTodos(id, todoAction[2], res);
      return;
    }

    if (req.method === 'POST') {
      const route = posts[url.pathname];
      if (!route) {
        sendJson(res, 404, { ok: false, error: `no POST route for ${url.pathname}` });
        return;
      }
      void readBody(req)
        .then((body) => route({ url, req, res, body }))
        .catch((e) => sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) }));
      return;
    }

    // Page Markdown is a read of the same rows the page shows, filtered by the same URL params.
    const pagePath = url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/todos';
    const format = url.searchParams.get('format');
    if ((req.method ?? 'GET') === 'GET' && pagePath && (format === 'md' || format === 'json')) {
      try {
        const snap = snapshot();
        const query = readTodoQuery(url.searchParams);
        if (format === 'json') {
          sendJson(res, 200, {
            generatedAt: snap.generatedAt,
            todos: selectTodos(snap.todos, query).map(slimTodo),
          });
        } else {
          const title = query.filter === 'all' && !query.project && !query.q
            ? 'intec web — todos'
            : `intec web — todos (${query.filter}${query.project ? ` · ${query.project}` : ''}${query.q ? ` · “${query.q}”` : ''})`;
          sendText(res, 200, renderStateMarkdown(snap, { ...query, table: true, title }), 'text/markdown; charset=utf-8');
        }
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (method === 'GET') {
      serveStatic(res, url.pathname, true);
      return;
    }
    res.writeHead(405).end('method not allowed');
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((e: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening);
      if (error.code === 'EADDRINUSE') reject(new Error(describePortInUse(requestedPort)));
      else reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  });
  const address = server.address();
  if (address && typeof address === 'object') port = address.port;
  localAllowed = allowedAuthorities({ host, port, addresses: options.addresses, hostname: options.hostname });
  const state: WebState = {
    version: 1,
    pid: process.pid,
    port,
    host,
    mode,
    controlKey,
    startedAt,
    logPath: webLogPath(options.home),
    // Absent for a loopback-only server, so an old state file keeps exactly its old shape.
    ...(publicHosts.length > 0 ? { publicHosts } : {}),
  };
  writeWebState(options.home, state);

  // The dashboard owns the 90s queue pass; the queue work runs in its own child process.
  const todoRunner = options.todoRunner
    ? startTodoRunner({ home: options.home, log, settings: options.todoRunner })
    : null;

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    todoRunner?.stop();
    stopPolling();
    for (const client of [...clients]) client.close('closed');
    clients.clear();
    clearWebState(options.home, process.pid);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    });
    markClosed();
  }

  return {
    port,
    host,
    url: `http://${isLoopback(host) ? host : probeHost(host)}:${port}/`,
    state,
    snapshot,
    close,
    closed,
  };
}

/** `INTEC_WEB_MODE` is set by the detached launcher and by the installed service unit. */
export function modeFromEnv(value = process.env.INTEC_WEB_MODE): WebMode {
  if (value === 'detached') return 'detached';
  if (value === 'service') return 'service';
  return 'foreground';
}

/** The control key is a bearer secret, so compare without leaking its prefix. */
export function sameControlKey(provided: string, expected: string): boolean {
  const left = Buffer.from(provided, 'utf-8');
  const right = Buffer.from(expected, 'utf-8');
  if (left.length !== right.length || right.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

export interface LoginPageOptions {
  error?: string;
  passwordSet: boolean;
}

const LOGIN_STYLE = `
  :root { color-scheme: dark }
  * { box-sizing: border-box }
  html, body { background:#101218 }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
    padding: calc(1.5rem + env(safe-area-inset-top, 0px)) max(1.5rem, env(safe-area-inset-right, 0px))
      calc(1.5rem + env(safe-area-inset-bottom, 0px)) max(1.5rem, env(safe-area-inset-left, 0px));
    background:#101218; color:#e9eaee; font:16px/1.5 ui-sans-serif, system-ui, sans-serif }
  form { width:min(92vw, 22rem); padding:1.5rem; border:1px solid #2d3342; border-radius:10px; background:#161a22 }
  h1 { margin:0 0 .35rem; font-size:1.05rem }
  p { margin:0 0 1rem; color:#a8adb8; font-size:.85rem }
  label { display:block; margin-bottom:.35rem; font-size:.8rem; color:#a8adb8 }
  input { width:100%; min-height:44px; padding:.6rem .7rem; border-radius:6px; border:1px solid #2d3342;
    background:#101218; color:inherit; font:inherit; font-size:16px }
  button { margin-top:1rem; width:100%; min-height:44px; padding:.6rem .7rem; border-radius:6px; border:0;
    background:#5ce0a8; color:#101218; font:inherit; font-weight:600; cursor:pointer }
  .error { margin:.85rem 0 0; color:#f87171; font-size:.85rem }
  code { background:#101218; border:1px solid #2d3342; border-radius:4px; padding:.1rem .3rem; font-size:.78rem }
`;

/** Server-rendered so the SPA never loads before a password is accepted. */
export function renderLoginPage(options: LoginPageOptions): string {
  const body = options.passwordSet
    ? `<form method="post" action="/login">
      <h1>intec web</h1>
      <p>Nhập mật khẩu đã đặt bằng <code>intec web passwd</code>.</p>
      <label for="password">Mật khẩu</label>
      <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
      <button type="submit">Đăng nhập</button>
      ${options.error ? `<p class="error">${escapeHtml(options.error)}</p>` : ''}
    </form>`
    : `<form method="post" action="/login">
      <h1>Chưa đặt mật khẩu</h1>
      <p>Chạy <code>intec web passwd</code> trong terminal để đặt mật khẩu, rồi tải lại trang này.</p>
      ${options.error ? `<p class="error">${escapeHtml(options.error)}</p>` : ''}
    </form>`;
  return `<!doctype html>
<html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#101218">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="intec web">
<title>intec web · Đăng nhập</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${LOGIN_STYLE}</style></head>
<body>${body}</body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sendLoginPage(res: http.ServerResponse, status: number, options: LoginPageOptions): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    // No script at all: the form posts, and only the manifest and icons load beside it.
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(renderLoginPage(options));
}