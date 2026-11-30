import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ALLOWED_RUNNERS, approveTodo, cancelTodo, findAgent, listAgents, loadTodos, normalizeOptional,
  retryTodo, updateQueueSettings, type AgentRow, type TodoItem, type TodoQueue,
} from '../todos.js';
import {
  listOrcaRepos, loadRegistry, orcaCommand, type OrcaRepo, type OrcaRun,
} from '../projects.js';
import { clearRun, listRuns, isStale, minutesSince, type RunState } from './runs.js';
import { loadModels, type ModelCache, type ModelRun } from './models.js';
import {
  addProjectFromOrca, addProjectFromPath, orcaSuggestions, projectViews, removeProject,
  type GitRun, type ProjectSuggestion, type ProjectView,
} from './projects-api.js';

/**
 * `intec web`: a loopback-only dashboard over the per-machine project registry and
 * todo queue. No framework, no auth beyond a per-run token, no remote access.
 */

export const DEFAULT_PORT = 4317;
export const POLL_MS = 5000;
const MAX_BODY_BYTES = 1024 * 1024;

export type Log = (line: string) => void;

export function makeToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

function timingSafeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function hostPort(authority: string, port: number): boolean {
  const value = authority.trim().toLowerCase();
  return value === `127.0.0.1:${port}` || value === `localhost:${port}` || value === `[::1]:${port}`;
}

/** A DNS-rebinding request carries a foreign Host, so only the loopback names pass. */
export function hostAllowed(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  return hostPort(hostHeader, port);
}

/** A cross-site POST carries its own Origin; a missing Origin (curl, tests) is fine. */
export function originAllowed(originHeader: string | undefined, port: number): boolean {
  if (!originHeader) return true;
  const value = originHeader.trim().toLowerCase();
  if (!value.startsWith('http://')) return false;
  return hostPort(value.slice('http://'.length), port);
}

export interface AuthorizeInput {
  method: string;
  host: string | undefined;
  origin: string | undefined;
  token: string | null;
  expected: string;
  port: number;
}

export interface AuthorizeResult {
  ok: boolean;
  status: number;
  reason: string;
}

/** Host first, then Origin, then the per-run token; every POST needs all three to pass. */
export function authorize(input: AuthorizeInput): AuthorizeResult {
  if (!hostAllowed(input.host, input.port)) {
    return { ok: false, status: 403, reason: `host "${input.host ?? ''}" is not loopback:${input.port}` };
  }
  if (input.method !== 'GET' && !originAllowed(input.origin, input.port)) {
    return { ok: false, status: 403, reason: `origin "${input.origin ?? ''}" is not this dashboard` };
  }
  if (!input.token || !timingSafeEqual(input.token, input.expected)) {
    return { ok: false, status: 401, reason: 'missing or wrong token; open the URL intec web printed' };
  }
  return { ok: true, status: 200, reason: '' };
}

/** Only the fields the browser actually sent are patched, so a partial save keeps the rest. */
export function settingsPatch(body: JsonBody): { maxParallel?: number; defaults?: Partial<{ agent: string; model: string | null; effort: string | null }> } {
  const patch: { maxParallel?: number; defaults?: Partial<{ agent: string; model: string | null; effort: string | null }> } = {};
  if (typeof body.maxParallel === 'number') patch.maxParallel = body.maxParallel;
  const raw = body.defaults;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return patch;
  const defaults = raw as Record<string, unknown>;
  const next: Partial<{ agent: string; model: string | null; effort: string | null }> = {};
  if (typeof defaults.agent === 'string') next.agent = defaults.agent;
  if (defaults.model === null || typeof defaults.model === 'string') {
    next.model = normalizeOptional(defaults.model);
  }
  if (defaults.effort === null || typeof defaults.effort === 'string') {
    next.effort = normalizeOptional(defaults.effort);
  }
  patch.defaults = next;
  return patch;
}

export function renderStateMarkdown(snap: Snapshot): string {
  const defaultModel = snap.settings.defaults.model ?? 'CHƯA CẤU HÌNH (chặn chạy agent)';
  const defaultEffort = snap.settings.defaults.effort ?? 'mặc định';
  const lines = [
    '# intec web snapshot',
    '',
    `- Generated: ${snap.generatedAt}`,
    `- Runner: ${snap.settings.runner}`,
    `- Default model: ${defaultModel}`,
    `- Default effort: ${defaultEffort}`,
    `- Max parallel: ${snap.settings.maxParallel}`,
    `- Projects: ${snap.projects.length}`,
    `- Todos: ${snap.todos.length}`,
    '',
    '## Todos',
    '',
  ];
  if (snap.todos.length === 0) {
    lines.push('No todos in queue.');
  } else {
    for (const todo of snap.todos) {
      const model = todo.run?.model ?? todo.model ?? 'unconfigured';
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
  ].join('\n');
}

export interface SettingsSnapshot {
  maxParallel: number;
  defaults: { agent: string; model: string | null; effort: string | null };
  runner: string;
  allowedRunners: readonly string[];
}

export interface TodoView extends TodoItem {
  run: RunState | null;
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
  /** Bind address; tests and production both use loopback. */
  host?: string;
}

export interface WebServerHandle {
  port: number;
  token: string;
  url: string;
  /** Current snapshot without asking the browser. */
  snapshot(): Snapshot;
  close(): Promise<void>;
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
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const MISSING_WEB = `<!doctype html><meta charset="utf-8"><title>intec web</title>
<body style="font:14px system-ui;padding:2rem;background:#0b0b0d;color:#e5e5e5">
<h1>Frontend not built</h1>
<p><code>dist/web</code> is missing. Run <code>npm run build</code> in the intec-kit repo, then reload.</p>
</body>`;

function portOwner(port: number): string | null {
  const attempts: { cmd: string; args: string[] }[] = [
    { cmd: 'lsof', args: ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pcn'] },
    { cmd: 'ss', args: ['-lptnH', `sport = :${port}`] },
  ];
  for (const attempt of attempts) {
    try {
      const out = execFileSync(attempt.cmd, attempt.args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (!out) continue;
      const pid = /(?:^|\n)p(\d+)/.exec(out)?.[1] ?? /\bpid=(\d+)/.exec(out)?.[1] ?? /\(\(\"([^"]+)\"/.exec(out)?.[1] ?? null;
      const command = /(?:^|\n)c([^\n]+)/.exec(out)?.[1] ?? /\(\("([^"]+)"/.exec(out)?.[1] ?? null;
      if (pid) return command ? `PID ${pid} (${command})` : `PID ${pid}`;
    } catch {
      // try the next tool
    }
  }
  return null;
}

export function describePortInUse(port: number): string {
  const owner = portOwner(port);
  return `port ${port} is already in use${owner ? ` by ${owner}` : ''}; stop that process or pass --port <n>`;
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
  const token = makeToken();
  const clients = new Set<http.ServerResponse>();
  let cachedRepos: OrcaRepo[] = [];
  let lastSerialized = '';
  let pollTimer: ReturnType<typeof setInterval> | null = null;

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
    const { runs, broken } = listRuns(options.home);
    const runById = new Map(runs.map((r) => [r.todoId, r]));
    const settings: SettingsSnapshot = {
      maxParallel: queue?.maxParallel ?? 2,
      defaults: queue?.defaults ?? { agent: 'pi', model: null, effort: null },
      runner: 'pi',
      allowedRunners: ALLOWED_RUNNERS,
    };
    const todos: TodoView[] = (queue?.items ?? []).map((item) => {
      const run = runById.get(item.id) ?? null;
      const agent = item.worktreePath ? findAgent(agents, item.worktreePath) : undefined;
      const last = run?.lastActivity?.at ?? null;
      return {
        ...item,
        run,
        stale: run ? isStale(run, now()) : false,
        staleMinutes: last ? Math.round(minutesSince(last, now())) : null,
        agentState: agent?.state ?? null,
      };
    });
    const reg = loadRegistry(options.home);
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

  function broadcast(force = false): void {
    if (clients.size === 0) return;
    let payload: string;
    try {
      payload = JSON.stringify(snapshot());
    } catch (e) {
      log(`snapshot failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!force && payload === lastSerialized) return;
    lastSerialized = payload;
    for (const client of clients) client.write(`data: ${payload}\n\n`);
  }

  function startPolling(): void {
    if (pollTimer !== null) return;
    pollTimer = setInterval(() => broadcast(), pollMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  function stopPolling(): void {
    if (pollTimer === null) return;
    clearInterval(pollTimer);
    pollTimer = null;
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

  function serveStatic(res: http.ServerResponse, rel: string): void {
    const root = path.resolve(options.webRoot);
    const requested = rel.startsWith('/') ? rel : `/${rel}`;
    const target = path.resolve(root, `.${requested}`);
    const inside = path.relative(root, target);
    if (inside.startsWith('..') || path.isAbsolute(inside)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    const indexPath = path.join(root, 'index.html');
    const asset = requested.startsWith('/assets/');
    // The app is a single page, so anything that is not a file falls back to index.html.
    let file: string | null = null;
    if (fs.existsSync(target) && fs.statSync(target).isFile()) file = target;
    else if (!asset) file = indexPath;
    if (!file || !fs.existsSync(file)) {
      if (asset || fs.existsSync(indexPath)) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(MISSING_WEB);
      return;
    }
    const type = CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(fs.readFileSync(file));
  }

  function readBody(req: http.IncomingMessage): Promise<JsonBody> {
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
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8').trim();
        if (!text) return resolve({});
        try {
          resolve(safeJsonParse(text));
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });
  }

  type Route = (ctx: {
    url: URL;
    req: http.IncomingMessage;
    res: http.ServerResponse;
    body: JsonBody;
  }) => void | Promise<void>;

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
    '/api/models/refresh': async ({ res }) => {
      try {
        const cache = loadModels({ home: options.home, command: options.piCommand, run: options.modelRun, refresh: true });
        sendJson(res, 200, { ok: true, ...cache });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}:${port}`);
    const provided = url.searchParams.get('token') ?? (typeof req.headers['x-intec-token'] === 'string' ? req.headers['x-intec-token'] : null);
    const auth = authorize({
      method: req.method ?? 'GET',
      host: req.headers.host,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      token: provided,
      expected: token,
      port,
    });
    if (!auth.ok) {
      // Static assets carry no token; they are public code, and data always goes through the API.
      const isAsset = (req.method ?? 'GET') === 'GET'
        && (url.pathname.startsWith('/assets/') || url.pathname === '/favicon.ico' || url.pathname === '/favicon.svg');
      if (!isAsset || !hostAllowed(req.headers.host, port)) {
        if (url.pathname.startsWith('/api/')) sendJson(res, auth.status, { ok: false, error: auth.reason });
        else res.writeHead(auth.status, { 'content-type': 'text/plain; charset=utf-8' }).end(auth.reason);
        return;
      }
    }

    if ((req.method ?? 'GET') === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write('retry: 2000\n\n');
      clients.add(res);
      startPolling();
      try {
        res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      } catch (e) {
        log(`snapshot failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      req.on('close', () => {
        clients.delete(res);
        if (clients.size === 0) stopPolling();
      });
      return;
    }

    if ((req.method ?? 'GET') === 'GET' && url.pathname === '/api/state') {
      try {
        sendJson(res, 200, snapshot());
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

    const todoAction = /^\/api\/todos\/(\d+)\/(approve|cancel|retry)$/.exec(url.pathname);
    if (req.method === 'POST' && todoAction) {
      void handlePostTodos(Number(todoAction[1]), todoAction[2], res);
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

    if ((req.method ?? 'GET') === 'GET') {
      serveStatic(res, url.pathname);
      return;
    }
    res.writeHead(405).end('method not allowed');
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

  return {
    port,
    token,
    url: `http://127.0.0.1:${port}/?token=${token}`,
    snapshot,
    close: async () => {
      stopPolling();
      for (const client of clients) client.end();
      clients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Used by `intec web` to fail with the PID instead of a bare EADDRINUSE. */
export { portOwner };