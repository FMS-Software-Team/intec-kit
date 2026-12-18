import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { approveTodo, cancelTodo, closeTodo, retryTodo, setQueuePaused, setTodoPriority, updateQueueSettings } from "../todos.js";
import type { CapacityMonitor } from "../capacity.js";
import { loadBasicAuthCredentials } from "../preview-config.js";
import { loadTodosTolerant } from "../preview-lifecycle.js";
import { DEFAULT_SKILL } from "../todos/types.js";
import { PREVIEW_LOG_MAX_BYTES, previewLogPath, readTailLog } from "../preview-redact.js";
import type { PreviewStatsCollector } from "../preview-stats.js";
import {
  buildExtendedCapacityPayload, buildQueuePayload, buildTodosPayload, serializeTodoDetail, stripUrlCredentials,
} from "../preview-view.js";
import {
  listOrcaRepos, loadRegistry, REVIEW_REMOVED_MESSAGE, setProjectModelConfig,
  type OrcaRun, type ProjectAgentModelPatch, type ProjectModelField, type ProjectModelPatch,
  type ProjectRegistry,
} from "../projects.js";
import { SESSION_COOKIE, loadAuth, parseCookies, type LoginLimiter } from "./auth.js";
import { publicHostAllowedIn } from "./authority.js";
import { parseFields, pickStateFields, readTodoQuery, renderTodoMarkdown, selectTodos, slimTodo, STATE_FIELDS } from "./ax.js";
import { CONTROL_HEADER, CONTROL_SHUTDOWN_PATH, HEALTH_PATH, type WebMode } from "./daemon.js";
import { STATIC_SECURITY_HEADERS, handleLoginRequest, sameControlKey } from "./login.js";
import {
  renderCapacityMarkdown,
  renderKanbanMarkdown,
  renderLlmsTxt,
  renderQueueMarkdown,
  renderStateMarkdown,
} from "./markdown.js";
import { loadModels, type ModelCache, type ModelRun } from "./models.js";
import { explicitPiAgentDir, loadSkillsAsync, type SkillRunAsync } from "./skills.js";
import { expandHome } from "../paths.js";
import { authorize, hostAllowedFor, hostAllowedIn, isLoopbackAddress, isProxyForwarded, originAllowedIn } from "./origin.js";
import { bearerOf, createToken, listTokens, revokeToken, verifyToken } from "../mcp-tokens.js";
import { handleMessage, spawnCli, type Rpc } from "../mcp.js";
import { addProjectFromOrca, addProjectFromPath, removeProject, type GitRun } from "./projects-api.js";
import { clearRun } from "./runs.js";
import { runTodoSend, type TodoSendSettings } from "./runner.js";
import {
  attachStream, safeJsonParse, settingsPatch, snapshotFrame, SNAPSHOT_SCHEMA_VERSION,
  type JsonBody, type Log, type Snapshot,
} from "./snapshot.js";
import type { SseClient } from "./sse.js";

const MAX_BODY_BYTES = 1024 * 1024;
const PROJECT_MODEL_FIELDS: readonly ProjectModelField[] = ['agent', 'model', 'effort', 'skill'];

/**
 * Parses the browser's partial `runner:` patch; absent keys stay absent and null/blank clears a
 * field. A `review` key is refused, as `/api/settings` refuses `defaults.review`.
 */
function projectModelConfigBody(body: JsonBody): { name: string; patch: ProjectModelPatch } {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) throw new Error('name is required');
  if (Object.hasOwn(body, 'review')) throw new Error(`review: ${REVIEW_REMOVED_MESSAGE}`);
  const patch: ProjectModelPatch = {};
  if (!('runner' in body) || body.runner === undefined) return { name, patch };
  const raw = body.runner;
  if (raw === null) return { name, patch: { runner: null } };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('runner must be an object or null');
  }
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!PROJECT_MODEL_FIELDS.includes(key as ProjectModelField)) {
      throw new Error(`runner.${key} is not supported (expected ${PROJECT_MODEL_FIELDS.join(', ')})`);
    }
  }
  const runner: ProjectAgentModelPatch = {};
  for (const field of PROJECT_MODEL_FIELDS) {
    if (!(field in source) || source[field] === undefined) continue;
    const value = source[field];
    if (value !== null && typeof value !== 'string') {
      throw new Error(`runner.${field} must be a string or null`);
    }
    runner[field] = value;
  }
  patch.runner = runner;
  return { name, patch };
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


const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const MISSING_WEB = `<!doctype html><meta charset="utf-8"><title>intec web</title>
<body style="font:14px system-ui;padding:2rem;background:#0b0b0d;color:#e5e5e5">
<h1>Frontend not built</h1>
<p><code>dist/web</code> is missing. Run <code>npm run build</code> in the intec-kit repo, then reload.</p>
</body>`;

export function sendText(res: http.ServerResponse, status: number, body: string, contentType: string): void {
  res.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
  });
  res.end(body);
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

type ApiErrorCode = 'INVALID_TRANSITION' | 'UNAUTHORIZED' | 'NOT_FOUND' | 'BAD_REQUEST' | 'CONFLICT' | 'INTERNAL_ERROR';

function sendApiError(
  res: http.ServerResponse,
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
): void {
  sendJson(res, status, {
    schemaVersion: '1',
    ok: false,
    error: { code, message, ...(details === undefined ? {} : { details }) },
  });
}

function readText(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body is too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function readBody(req: http.IncomingMessage): Promise<JsonBody> {
  return readText(req).then((text) => {
    const trimmed = text.trim();
    if (!trimmed) return {};
    return safeJsonParse(trimmed);
  });
}

const isPublicPath = (pathname: string): boolean =>
  pathname.startsWith("/assets/")
  || pathname.startsWith("/icons/")
  || pathname === "/favicon.ico"
  || pathname === "/favicon.svg"
  || pathname === "/apple-touch-icon.png"
  || pathname === "/manifest.webmanifest"
  || pathname === "/sw.js"
  || pathname === "/offline.html";

function staticCacheControl(requested: string): string {
  if (requested.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  if (requested === "/manifest.webmanifest" || requested === "/offline.html") return "no-cache";
  if (requested.startsWith("/icons/")
    || requested === "/apple-touch-icon.png"
    || requested === "/favicon.ico"
    || requested === "/favicon.svg") return "public, max-age=86400";
  return "no-store";
}

function serveStatic(webRoot: string, res: http.ServerResponse, rel: string, spaFallback = false): void {
  const root = path.resolve(webRoot);
  const requested = rel.startsWith("/") ? rel : `/${rel}`;
  const target = path.resolve(root, `.${requested}`);
  const inside = path.relative(root, target);
  if (inside.startsWith("..") || path.isAbsolute(inside)) {
    res.writeHead(403, { ...STATIC_SECURITY_HEADERS, "cache-control": "no-store" }).end("forbidden");
    return;
  }
  const indexPath = path.join(root, "index.html");
  const asset = requested.startsWith("/assets/") || requested.startsWith("/icons/");
  const neverFallback = asset || path.posix.extname(requested) !== "";
  let file: string | null = null;
  if (fs.existsSync(target) && fs.statSync(target).isFile()) file = target;
  else if (!neverFallback && spaFallback) file = indexPath;
  if (!file || !fs.existsSync(file)) {
    if (neverFallback || fs.existsSync(indexPath)) {
      res.writeHead(404, {
        ...STATIC_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
      }).end("not found");
      return;
    }
    res.writeHead(200, {
      ...STATIC_SECURITY_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    });
    res.end(MISSING_WEB);
    return;
  }
  const served = file === indexPath ? "/index.html" : requested;
  const headers: Record<string, string> = {
    ...STATIC_SECURITY_HEADERS,
    "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
    "cache-control": staticCacheControl(served),
  };
  if (served === "/index.html") headers["content-security-policy"] = APP_CSP;
  if (served === "/sw.js") headers["service-worker-allowed"] = "/";
  res.writeHead(200, headers);
  res.end(fs.readFileSync(file));
}

export interface RouterContext {
  home: string;
  webRoot: string;
  host: string;
  port: () => number;
  mode: WebMode;
  startedAt: string;
  controlKey: string;
  cmd: string;
  piCommand: string;
  run?: OrcaRun;
  modelRun?: ModelRun;
  skillRun?: SkillRunAsync;
  git?: GitRun;
  todoSend?: TodoSendSettings;
  now: () => number;
  log: Log;
  limiter: LoginLimiter;
  localAllowed: () => Set<string>;
  publicAllowed: Set<string>;
  clients: Set<SseClient>;
  getLastSerialized: () => string;
  setLastSerialized: (key: string) => void;
  startPolling: () => void;
  stopPolling: () => void;
  snapshot: () => Snapshot;
  broadcast: (force?: boolean) => void;
  capacityMonitor: CapacityMonitor;
  statsCollector?: PreviewStatsCollector;
  close: () => Promise<void>;
}

export function createRequestHandler(ctx: RouterContext): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const hostAllowedNow = (hostHeader: string | undefined): boolean =>
    hostAllowedFor(ctx.localAllowed(), ctx.publicAllowed, hostHeader);
  const isLocalRequest = (req: http.IncomingMessage): boolean =>
    !isProxyForwarded(req) && hostAllowedIn(ctx.localAllowed(), req.headers.host);
  const secureLogin = (req: http.IncomingMessage): boolean => {
    if (publicHostAllowedIn(ctx.publicAllowed, req.headers.host)) return true;
    if (!isProxyForwarded(req) || !isLoopbackAddress(req.socket.remoteAddress)) return false;
    const proto = req.headers["x-forwarded-proto"];
    const value = Array.isArray(proto) ? proto[0] : proto;
    return typeof value === "string" && value.split(",")[0].trim().toLowerCase().startsWith("https");
  };

  type Route = (args: { url: URL; req: http.IncomingMessage; res: http.ServerResponse; body: JsonBody }) => void | Promise<void>;

  function openEventsStream(req: http.IncomingMessage, res: http.ServerResponse): void {
    attachStream({
      req,
      res,
      session: parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? "",
      clients: ctx.clients,
      startPolling: ctx.startPolling,
      stopPolling: ctx.stopPolling,
      log: ctx.log,
      openingFrame: () => {
        const frame = snapshotFrame(ctx.snapshot());
        return { key: frame.key, text: `data: ${frame.payload}\n\n` };
      },
      onOpened: (key) => {
        if (ctx.clients.size === 1) ctx.setLastSerialized(key);
      },
    });
  }

  async function handlePostTodos(id: number, action: string, res: http.ServerResponse): Promise<void> {
    try {
      if (action === "approve") {
        const { item, unlocked } = approveTodo(ctx.home, id);
        sendJson(res, 200, { ok: true, item, unlocked });
      } else if (action === "cancel") {
        sendJson(res, 200, { ok: true, item: cancelTodo(ctx.home, id, { actor: "dashboard" }) });
      } else if (action === "retry") {
        const item = retryTodo(ctx.home, id, { actor: "dashboard" });
        clearRun(ctx.home, id);
        sendJson(res, 200, { ok: true, item });
      } else {
        sendJson(res, 404, { ok: false, error: `unknown todo action "${action}"` });
      }
      ctx.broadcast(true);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** `close` removes worktrees, so it reads a body: `{ force?, keepBranch? }`. */
  async function handleCloseTodo(id: number, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const body = await readBody(req);
      const result = closeTodo(ctx.home, id, {
        force: body.force === true,
        keepBranch: body.keepBranch === true,
        actor: "dashboard",
        cmd: ctx.cmd,
        run: ctx.run,
      });
      ctx.broadcast(true);
      if (result.failed.length > 0) {
        // A partial close already removed the other worktrees; the failures stay on the todo.
        sendApiError(
          res,
          409,
          "CONFLICT",
          `close: ${result.failed.length}/${result.removed.length + result.failed.length} worktree chưa xoá — ${result.failed.map((f) => `${f.path}: ${f.error}`).join('; ')}`,
          {
            removed: result.removed,
            failed: result.failed,
            uncommitted: result.failed.some((failure) => failure.uncommitted),
          },
        );
        return;
      }
      sendJson(res, 200, {
        schemaVersion: "1",
        ok: true,
        item: result.item,
        unlocked: result.unlocked,
        removed: result.removed,
        closed: result.closed,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const notFound = message.includes("no todo #");
      const refused = /only a settled todo/.test(message);
      sendApiError(
        res,
        notFound ? 404 : 400,
        notFound ? "NOT_FOUND" : refused ? "INVALID_TRANSITION" : "BAD_REQUEST",
        message,
      );
    }
  }

  async function handleSendTodo(id: number, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const body = await readBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) throw new Error("text is required");
      const result = await runTodoSend(ctx.home, id, text, ctx.todoSend);
      if (result.code !== 0) {
        const failure = result.output.trim() || `intec todo send exited with code ${result.code}`;
        sendJson(res, 400, { ok: false, error: failure });
        return;
      }
      sendJson(res, 200, { ok: true });
      ctx.broadcast(true);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const posts: Record<string, Route> = {
    "/api/projects": async ({ res, body }) => {
      try {
        const input = body;
        const mode = String(input.mode ?? "");
        const alias = typeof input.alias === "string" ? input.alias : undefined;
        const role = typeof input.role === "string" ? input.role : undefined;
        if (mode === "orca") {
          const result = addProjectFromOrca(
            { repoId: typeof input.repoId === "string" ? input.repoId : undefined, path: typeof input.path === "string" ? input.path : undefined, alias, role },
            { home: ctx.home, repos: listOrcaRepos(ctx.cmd, ctx.run) },
          );
          sendJson(res, 200, { ok: true, ...result });
        } else if (mode === "path") {
          if (typeof input.path !== "string" || !input.path.trim()) throw new Error("a repository path is required");
          const result = addProjectFromPath({ path: input.path, alias, role }, {
            home: ctx.home, cmd: ctx.cmd, run: ctx.run, git: ctx.git,
          });
          sendJson(res, 200, { ok: true, ...result });
        } else {
          sendJson(res, 400, { ok: false, error: "mode must be \"orca\" or \"path\"" });
        }
        ctx.broadcast(true);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    "/api/projects/config": async ({ res, body }) => {
      try {
        const { name, patch } = projectModelConfigBody(body);
        const result = setProjectModelConfig(ctx.home, name, patch);
        sendJson(res, 200, { ok: true, changed: result.changed });
        ctx.broadcast(true);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    "/api/projects/remove": async ({ res, body }) => {
      try {
        const name = String(body.name ?? "");
        sendJson(res, 200, { ok: true, removed: removeProject(ctx.home, name) });
        ctx.broadcast(true);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    "/api/settings": async ({ res, body }) => {
      try {
        const queue = updateQueueSettings(ctx.home, settingsPatch(body));
        sendJson(res, 200, { ok: true, settings: queue });
        ctx.broadcast(true);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    "/api/queue/pause": async ({ res, body }) => {
      try {
        const rawProject = body.project;
        if (rawProject !== undefined && (typeof rawProject !== "string" || !rawProject.trim())) {
          sendApiError(res, 400, "BAD_REQUEST", "project must be a non-empty string when provided");
          return;
        }
        const project = typeof rawProject === "string" ? rawProject.trim() : undefined;
        const queue = setQueuePaused(ctx.home, { global: !project, project, paused: true, actor: "dashboard" });
        sendJson(res, 200, { schemaVersion: "1", ok: true, paused: queue.paused ?? {} });
        ctx.broadcast(true);
      } catch (e) {
        sendApiError(res, 400, "BAD_REQUEST", e instanceof Error ? e.message : String(e));
      }
    },
    "/api/queue/resume": async ({ res, body }) => {
      try {
        const rawProject = body.project;
        if (rawProject !== undefined && (typeof rawProject !== "string" || !rawProject.trim())) {
          sendApiError(res, 400, "BAD_REQUEST", "project must be a non-empty string when provided");
          return;
        }
        const project = typeof rawProject === "string" ? rawProject.trim() : undefined;
        const queue = setQueuePaused(ctx.home, { global: !project, project, paused: false, actor: "dashboard" });
        sendJson(res, 200, { schemaVersion: "1", ok: true, paused: queue.paused ?? {} });
        ctx.broadcast(true);
      } catch (e) {
        sendApiError(res, 400, "BAD_REQUEST", e instanceof Error ? e.message : String(e));
      }
    },
    "/api/mcp/tokens": async ({ res, body }) => {
      try {
        const { token, info } = createToken(ctx.home, String(body.label ?? ""));
        sendJson(res, 200, { ok: true, token, info });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    "/api/mcp/tokens/revoke": async ({ res, body }) => {
      sendJson(res, 200, { ok: true, revoked: revokeToken(ctx.home, String(body.id ?? "")) });
    },
    "/api/models/refresh": async ({ res }) => {
      try {
        const cache = loadModels({ home: ctx.home, command: ctx.piCommand, run: ctx.modelRun, refresh: true });
        sendJson(res, 200, { ok: true, ...cache });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  const mcpRun = spawnCli(ctx.home);

  /** MCP qua HTTP: Bearer token thay cho cookie phiên; vẫn kiểm Host/Origin chống DNS rebinding. */
  async function handleMcpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reject = (status: number, error: string): void => sendJson(res, status, { ok: false, error });
    if ((req.method ?? "GET") !== "POST") {
      res.setHeader("allow", "POST");
      reject(405, "chỉ nhận POST (JSON-RPC)");
      return;
    }
    if (!hostAllowedFor(ctx.localAllowed(), ctx.publicAllowed, req.headers.host)) {
      reject(403, `host "${req.headers.host ?? ""}" không phải địa chỉ intec web bind`);
      return;
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin !== undefined && !originAllowedIn(ctx.localAllowed(), origin, ctx.publicAllowed)) {
      reject(403, `origin "${origin}" không phải dashboard này`);
      return;
    }
    const token = bearerOf(typeof req.headers.authorization === "string" ? req.headers.authorization : undefined);
    if (!token || !verifyToken(ctx.home, token)) {
      res.setHeader("www-authenticate", 'Bearer realm="intec-mcp"');
      reject(401, "thiếu hoặc sai token: tạo ở intec web > Cài đặt > MCP, hoặc `intec mcp token create`");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readText(req));
    } catch {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON không hợp lệ" } });
      return;
    }
    const replies: Record<string, unknown>[] = [];
    for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
      if (typeof msg !== "object" || msg === null) continue;
      const out = await handleMessage(mcpRun, msg as Rpc);
      if (out) replies.push(out);
    }
    if (replies.length === 0) {
      res.writeHead(202, { "cache-control": "no-store" }).end();
      return;
    }
    sendJson(res, 200, Array.isArray(parsed) ? replies : replies[0]);
  }

  return async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const port = ctx.port();
    const url = new URL(req.url ?? "/", `http://${ctx.host}:${port}`);

    if (url.pathname === HEALTH_PATH) {
      if (!isLocalRequest(req)) {
        res.writeHead(403, {
          ...STATIC_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
        }).end("forbidden");
        return;
      }
      sendJson(res, 200, { ok: true, pid: process.pid, port, host: ctx.host, mode: ctx.mode, startedAt: ctx.startedAt });
      return;
    }

    if (url.pathname === "/login") {
      await handleLoginRequest(req, res, {
        home: ctx.home,
        limiter: ctx.limiter,
        localAllowed: ctx.localAllowed(),
        publicAllowed: ctx.publicAllowed,
        hostAllowedNow,
        secureLogin,
        readText,
      });
      return;
    }

    if (method === "POST" && url.pathname === CONTROL_SHUTDOWN_PATH) {
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { ok: false, error: "chỉ nhận từ loopback" });
        return;
      }
      const key = typeof req.headers[CONTROL_HEADER] === "string" ? req.headers[CONTROL_HEADER] : "";
      if (!sameControlKey(key, ctx.controlKey)) {
        sendJson(res, 401, { ok: false, error: "control key sai hoặc thiếu" });
        return;
      }
      sendJson(res, 200, { ok: true, pid: process.pid });
      setTimeout(() => {
        void ctx.close();
      }, 20);
      return;
    }

    if (url.pathname === "/mcp") {
      await handleMcpRequest(req, res);
      return;
    }

    const config = loadAuth(ctx.home);
    const auth = authorize({
      method,
      host: req.headers.host,
      origin: typeof req.headers.origin === "string" ? req.headers.origin : undefined,
      cookie: req.headers.cookie,
      secret: config?.secret ?? null,
      allowed: ctx.localAllowed(),
      publicAllowed: ctx.publicAllowed,
      now: ctx.now(),
    });
    if (!auth.ok) {
      if (isPublicPath(url.pathname) && hostAllowedNow(req.headers.host)) {
        serveStatic(ctx.webRoot, res, url.pathname);
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        sendJson(res, auth.status, { ok: false, error: auth.reason });
        return;
      }
      if (method === "GET" && auth.status === 401) {
        res.writeHead(303, { location: "/login", "cache-control": "no-store" }).end();
        return;
      }
      res.writeHead(auth.status, { "content-type": "text/plain; charset=utf-8" }).end(auth.reason);
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/mcp/tokens") {
      sendJson(res, 200, { ok: true, tokens: listTokens(ctx.home) });
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/events") {
      openEventsStream(req, res);
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/capacity") {
      try {
        sendJson(res, 200, buildExtendedCapacityPayload({
          home: ctx.home,
          base: ctx.capacityMonitor.peek(),
          statsCollector: ctx.statsCollector,
          now: ctx.now(),
        }));
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/queue") {
      try {
        sendJson(res, 200, buildQueuePayload({ home: ctx.home, now: ctx.now() }));
      } catch (e) {
        sendApiError(res, 500, "INTERNAL_ERROR", e instanceof Error ? e.message : String(e));
      }
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/todos") {
      try {
        sendJson(res, 200, buildTodosPayload({
          home: ctx.home,
          statsCollector: ctx.statsCollector,
          now: ctx.now(),
        }));
      } catch (e) {
        sendApiError(res, 500, "INTERNAL_ERROR", e instanceof Error ? e.message : String(e));
      }
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/state") {
      try {
        const snap = ctx.snapshot();
        const view = url.searchParams.get("view");
        if (view === "todos") {
          sendJson(res, 200, {
            schemaVersion: SNAPSHOT_SCHEMA_VERSION, generatedAt: snap.generatedAt, todos: snap.todos.map(slimTodo),
          });
        } else if (url.searchParams.has("fields")) {
          const fields = parseFields(url.searchParams.get("fields"));
          if (fields.length === 0) {
            sendJson(res, 400, {
              ok: false,
              error: "fields chọn không có trường nào đúng; xem allowed",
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

    const todoMarkdown = /^\/api\/todos\/(\d+)\.md$/.exec(url.pathname);
    if ((req.method ?? "GET") === "GET" && todoMarkdown) {
      try {
        const id = Number(todoMarkdown[1]);
        const todo = ctx.snapshot().todos.find((item) => item.id === id);
        if (!todo) {
          sendJson(res, 404, { ok: false, error: `todo #${id} not found` });
          return;
        }
        sendText(res, 200, renderTodoMarkdown(todo, ctx.home), "text/markdown; charset=utf-8");
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const todoPreviewLog = /^\/api\/todos\/([^/]+)\/preview-log$/.exec(url.pathname);
    if ((req.method ?? "GET") === "GET" && todoPreviewLog) {
      const rawId = todoPreviewLog[1];
      if (!/^\d+$/.test(rawId) || Number(rawId) <= 0) {
        sendApiError(res, 400, "BAD_REQUEST", "todo id must be a positive integer");
        return;
      }
      const id = Number(rawId);
      const rawRound = url.searchParams.get("round");
      if (rawRound !== null && (!/^\d+$/.test(rawRound) || Number(rawRound) <= 0)) {
        sendApiError(res, 400, "BAD_REQUEST", "round must be a positive integer");
        return;
      }
      try {
        const queue = loadTodosTolerant(ctx.home);
        const item = queue.items.find((t) => t.id === id);
        if (!item) {
          sendApiError(res, 404, "NOT_FOUND", `todo #${id} not found`);
          return;
        }
        const round = rawRound !== null ? Number(rawRound) : (item.preview?.round && item.preview.round > 0 ? item.preview.round : 1);
        const logsRoot = path.resolve(ctx.home, ".config", "intec", "preview-logs");
        const logFile = path.resolve(previewLogPath(ctx.home, id, round));
        if (!logFile.startsWith(`${logsRoot}${path.sep}`)) {
          sendApiError(res, 400, "BAD_REQUEST", "invalid preview log path");
          return;
        }
        const exists = fs.existsSync(logFile);
        const tail = exists ? readTailLog(logFile, PREVIEW_LOG_MAX_BYTES) : { log: "", truncated: false };
        sendJson(res, 200, {
          schemaVersion: "1",
          ok: true,
          todoId: id,
          round,
          exists,
          truncated: tail.truncated,
          log: tail.log,
        });
      } catch (e) {
        sendApiError(res, 500, "INTERNAL_ERROR", e instanceof Error ? e.message : String(e));
      }
      return;
    }

    const todoDetail = /^\/api\/todos\/(\d+)$/.exec(url.pathname);
    if ((req.method ?? "GET") === "GET" && todoDetail) {
      try {
        const id = Number(todoDetail[1]);
        const queue = loadTodosTolerant(ctx.home);
        const item = queue.items.find((t) => t.id === id);
        if (!item) {
          sendApiError(res, 404, "NOT_FOUND", `todo #${id} not found`);
          return;
        }
        let reg: ProjectRegistry | null = null;
        try { reg = loadRegistry(ctx.home); } catch { reg = null; }
        sendJson(res, 200, serializeTodoDetail({
          home: ctx.home,
          item,
          queue,
          registry: reg,
          statsCollector: ctx.statsCollector,
          now: ctx.now(),
        }));
      } catch (e) {
        sendApiError(res, 500, "INTERNAL_ERROR", e instanceof Error ? e.message : String(e));
      }
      return;
    }

    if ((req.method ?? "GET") === "GET" && (url.pathname === "/api/state.md" || url.pathname === "/index.md")) {
      try {
        sendText(res, 200, renderStateMarkdown(ctx.snapshot()), "text/markdown; charset=utf-8");
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/llms.txt") {
      try {
        sendText(res, 200, renderLlmsTxt(ctx.snapshot()), "text/plain; charset=utf-8");
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/models") {
      const cache: ModelCache = loadModels({
        home: ctx.home, command: ctx.piCommand, run: ctx.modelRun,
        refresh: url.searchParams.get("refresh") === "1",
      });
      sendJson(res, 200, cache);
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/skills") {
      // pi lists skills per directory (`<cwd>/.pi/skills`), so the catalogue is read in a project.
      let cwd = ctx.home;
      const project = url.searchParams.get("project");
      try {
        const reg = loadRegistry(ctx.home);
        const entry = project ? reg?.sessions.find((s) => s.name === project) : reg?.sessions[0];
        if (project && !entry) {
          sendApiError(res, 404, "NOT_FOUND", `project "${project}" is not in the registry`);
          return;
        }
        if (entry) cwd = path.resolve(expandHome(entry.cwd, ctx.home));
      } catch (e) {
        if (project) {
          sendApiError(res, 500, "INTERNAL_ERROR", e instanceof Error ? e.message : String(e));
          return;
        }
      }
      // pi takes seconds to answer; the request waits on a child, never on the event loop.
      const catalogue = await loadSkillsAsync({
        home: ctx.home, cwd, command: ctx.piCommand, run: ctx.skillRun, agentDir: explicitPiAgentDir(ctx.home),
        refresh: url.searchParams.get("refresh") === "1",
      });
      // The web shows what a blank skill field falls back to; the server owns both values.
      let configured: unknown;
      try {
        configured = loadTodosTolerant(ctx.home).defaults?.skill;
      } catch {
        configured = undefined;
      }
      const defaultSkill = typeof configured === "string" && configured.trim() ? configured.trim() : DEFAULT_SKILL;
      sendJson(res, 200, { ...catalogue, defaultSkill, builtinSkill: DEFAULT_SKILL });
      return;
    }

    const todoPreviewAccess = /^\/api\/todos\/([^/]+)\/preview-access$/.exec(url.pathname);
    if (req.method === "POST" && todoPreviewAccess) {
      const rawId = todoPreviewAccess[1];
      if (!/^\d+$/.test(rawId) || Number(rawId) <= 0) {
        sendApiError(res, 400, "BAD_REQUEST", "todo id must be a positive integer");
        return;
      }
      const id = Number(rawId);
      try {
        const queue = loadTodosTolerant(ctx.home);
        const item = queue.items.find((t) => t.id === id);
        if (!item) {
          sendApiError(res, 404, "NOT_FOUND", `todo #${id} not found`);
          return;
        }
        const loaded = loadBasicAuthCredentials(ctx.home);
        if (!loaded.credentials) {
          sendApiError(res, 500, "INTERNAL_ERROR", loaded.error ?? "preview basic auth credentials unavailable");
          return;
        }
        sendJson(res, 200, {
          schemaVersion: "1",
          ok: true,
          todoId: id,
          previewUrl: stripUrlCredentials(item.preview?.previewUrl),
          username: loaded.credentials.username,
          password: loaded.credentials.password,
        });
      } catch (e) {
        sendApiError(res, 500, "INTERNAL_ERROR", e instanceof Error ? e.message : String(e));
      }
      return;
    }

    const todoPriority = /^\/api\/todos\/([^/]+)\/priority$/.exec(url.pathname);
    if (req.method === "POST" && todoPriority) {
      const rawId = todoPriority[1];
      if (!/^\d+$/.test(rawId) || Number(rawId) <= 0) {
        sendApiError(res, 400, "BAD_REQUEST", "todo id must be a positive integer");
        return;
      }
      const id = Number(rawId);
      void readBody(req)
        .then((body) => {
          const priority = body.priority;
          if (typeof priority !== "number" || !Number.isFinite(priority)) {
            sendApiError(res, 400, "BAD_REQUEST", "priority must be a finite number");
            return;
          }
          const item = setTodoPriority(ctx.home, id, priority, "dashboard");
          sendJson(res, 200, { schemaVersion: "1", ok: true, id: item.id, priority: item.priority ?? 0 });
          ctx.broadcast(true);
        })
        .catch((e) => {
          const msg = e instanceof Error ? e.message : String(e);
          const code: ApiErrorCode = msg.includes("no todo #") ? "NOT_FOUND" : "BAD_REQUEST";
          const status = code === "NOT_FOUND" ? 404 : 400;
          sendApiError(res, status, code, msg);
        });
      return;
    }

    const todoAction = /^\/api\/todos\/(\d+)\/(approve|cancel|retry|send|close)$/.exec(url.pathname);
    if (req.method === "POST" && todoAction) {
      const id = Number(todoAction[1]);
      if (todoAction[2] === "send") void handleSendTodo(id, req, res);
      else if (todoAction[2] === "close") void handleCloseTodo(id, req, res);
      else void handlePostTodos(id, todoAction[2], res);
      return;
    }

    if (req.method === "POST") {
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

    const pagePath = url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/todos";
    const format = url.searchParams.get("format");
    if ((req.method ?? "GET") === "GET" && pagePath && (format === "md" || format === "json")) {
      try {
        const viewParam = url.searchParams.get("view");
        const modeParam = url.searchParams.get("mode");
        if (viewParam === "queue") {
          const queuePayload = buildQueuePayload({ home: ctx.home, now: ctx.now() });
          if (format === "json") sendJson(res, 200, queuePayload);
          else sendText(res, 200, renderQueueMarkdown(queuePayload), "text/markdown; charset=utf-8");
          return;
        }
        if (viewParam === "capacity") {
          const capPayload = buildExtendedCapacityPayload({
            home: ctx.home,
            base: ctx.capacityMonitor.peek(),
            statsCollector: ctx.statsCollector,
            now: ctx.now(),
          });
          if (format === "json") sendJson(res, 200, capPayload);
          else sendText(res, 200, renderCapacityMarkdown(capPayload), "text/markdown; charset=utf-8");
          return;
        }
        if (viewParam === "kanban" || (viewParam === "todos" && modeParam === "kanban")) {
          const todosPayload = buildTodosPayload({
            home: ctx.home,
            statsCollector: ctx.statsCollector,
            now: ctx.now(),
          });
          if (format === "json") sendJson(res, 200, todosPayload);
          else sendText(res, 200, renderKanbanMarkdown(todosPayload.items, todosPayload.generatedAt), "text/markdown; charset=utf-8");
          return;
        }
        const snap = ctx.snapshot();
        const query = readTodoQuery(url.searchParams);
        if (format === "json") {
          sendJson(res, 200, {
            schemaVersion: SNAPSHOT_SCHEMA_VERSION,
            generatedAt: snap.generatedAt,
            todos: selectTodos(snap.todos, query).map(slimTodo),
          });
        } else {
          const title = query.filter === "all" && !query.project && !query.q
            ? "intec web — todos"
            : `intec web — todos (${query.filter}${query.project ? ` · ${query.project}` : ""}${query.q ? ` · “${query.q}”` : ""})`;
          sendText(res, 200, renderStateMarkdown(snap, { ...query, table: true, title }), "text/markdown; charset=utf-8");
        }
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (method === "GET") {
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        sendApiError(res, 404, "NOT_FOUND", `unknown API path: ${url.pathname}`);
        return;
      }
      serveStatic(ctx.webRoot, res, url.pathname, true);
      return;
    }
    res.writeHead(405).end("method not allowed");
  };
}
