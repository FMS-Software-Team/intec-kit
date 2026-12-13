import type http from "node:http";
import {
  ALLOWED_RUNNERS, findAgent, listAgents, loadTodos, normalizeOptional,
  resolveReviewer, resolveRunner, resolveTimer,
  TIMER_INTERVAL_MAX, TIMER_INTERVAL_MIN,
  type AgentRow, type ReviewConfig, type TimerPatch, type TodoDefaults, type TodoItem, type TodoQueue,
} from "../todos.js";
import { listOrcaRepos, loadRegistry, type OrcaRepo, type OrcaRun } from "../projects.js";
import type { CapacityPayload } from "../capacity.js";
import type { HostMemory } from "../memory.js";
import type { LoginLimiter } from "./auth.js";
import type { WebMode, WebState } from "./daemon.js";
import type { ModelRun } from "./models.js";
import { orcaSuggestions, projectViews, type GitRun, type ProjectSuggestion, type ProjectView } from "./projects-api.js";
import { isStale, listRuns, minutesSince, type RunState } from "./runs.js";
import type { TodoRunnerSettings, TodoSendSettings } from "./runner.js";
import { SseClient, responseSink } from "./sse.js";

export const DEFAULT_PORT = 4317;
export const DEFAULT_HOST = '127.0.0.1';
export const POLL_MS = 5000;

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

export type DefaultsPatch = Partial<Pick<TodoDefaults, 'agent' | 'model' | 'effort' | 'notifyThread' | 'notifyPrompt'>> & {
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
  if (defaults.notifyPrompt === null || typeof defaults.notifyPrompt === 'string') {
    next.notifyPrompt = defaults.notifyPrompt;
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

export interface SettingsSnapshot {
  maxParallel: number;
  defaults: {
    agent: string;
    model: string | null;
    effort: string | null;
    notifyThread?: string | null;
    notifyPrompt?: string | null;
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
  schemaVersion: '1';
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
  /** How often the capacity monitor samples the machine; default 5 seconds. */
  capacityIntervalMs?: number;
  /** Test seam: the process tree of one Orca terminal, and its RSS. */
  capacityPidsOf?: (handle: string) => number[];
  capacityRssMb?: (pids: number[]) => number;
  /** Test seam: host RAM and the memory pressure stall indicator. */
  hostMemory?: () => HostMemory;
}

export interface WebServerHandle {
  port: number;
  host: string;
  url: string;
  state: WebState;
  /** Current snapshot without asking the browser. */
  snapshot(): Snapshot;
  /** Latest capacity payload (sampled when the cached one is older than one tick). */
  capacity(): CapacityPayload;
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


export interface SnapshotDeps {
  home: string;
  cmd: string;
  run?: OrcaRun;
  now: () => number;
  cachedRepos: OrcaRepo[];
  setCachedRepos: (repos: OrcaRepo[]) => void;
}

export function buildSnapshot(deps: SnapshotDeps): Snapshot {
  const { home, cmd, run, now } = deps;
  const errors: Snapshot["errors"] = {};
  let repos: OrcaRepo[] = [];
  let agents: AgentRow[] = [];
  try {
    repos = listOrcaRepos(cmd, run);
    deps.setCachedRepos(repos);
  } catch (e) {
    repos = deps.cachedRepos;
    errors.orca = e instanceof Error ? e.message : String(e);
  }
  try {
    agents = listAgents(cmd, run);
  } catch (e) {
    errors.orca = errors.orca ?? (e instanceof Error ? e.message : String(e));
  }
  let queue: TodoQueue | null = null;
  try {
    queue = loadTodos(home);
  } catch (e) {
    errors.queue = e instanceof Error ? e.message : String(e);
  }
  const { runs, reviewRuns, broken } = listRuns(home);
  const runById = new Map(runs.map((r) => [r.todoId, r]));
  // Only the newest attempt is shown; an older reviewer record is history, not current state.
  const reviewRunById = new Map<number, RunState>();
  for (const r of reviewRuns) {
    const current = reviewRunById.get(r.todoId);
    if (!current || (r.attempt ?? 0) > (current.attempt ?? 0)) reviewRunById.set(r.todoId, r);
  }
  const settings: SettingsSnapshot = {
    maxParallel: queue?.maxParallel ?? 2,
    defaults: queue?.defaults ?? { agent: "pi", model: null, effort: null },
    timer: resolveTimer(queue?.timer),
    runner: "pi",
    allowedRunners: ALLOWED_RUNNERS,
  };
  const reg = loadRegistry(home);
  const todos: TodoView[] = (queue?.items ?? []).map((item) => {
    const r = runById.get(item.id) ?? null;
    const agent = item.worktreePath ? findAgent(agents, item.worktreePath) : undefined;
    const last = r?.lastActivity?.at ?? null;
    return {
      ...item,
      run: r,
      reviewRun: reviewRunById.get(item.id) ?? null,
      runner: resolveRunner(reg, item, queue ?? { defaults: undefined }),
      reviewer: resolveReviewer(reg, item, queue ?? { defaults: undefined }),
      stale: r ? isStale(r, now()) : false,
      staleMinutes: last ? Math.round(minutesSince(last, now())) : null,
      agentState: agent?.state ?? null,
    };
  });
  return {
    generatedAt: new Date(now()).toISOString(),
    schemaVersion: '1',
    settings,
    projects: projectViews(reg, repos, home),
    suggestions: orcaSuggestions(reg, repos),
    todos,
    brokenRuns: broken,
    errors,
  };
}

export function snapshotFrame(snap: Snapshot): { key: string; payload: string } {
  const data = JSON.stringify({ ...snap, generatedAt: undefined });
  return {
    key: data,
    payload: `{"generatedAt":${JSON.stringify(snap.generatedAt)},${data.slice(1)}`,
  };
}
