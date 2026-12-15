import crypto from "node:crypto";
import http from "node:http";
import { CAPACITY_SAMPLE_INTERVAL_MS, CapacityMonitor, listTerminalsVia, type CapacityPayload } from "../capacity.js";
import { PreviewStatsCollector, listRunningPreviewTodoContainers } from "../preview-stats.js";
import { orcaCommand, resolvePiExecutable, type OrcaRepo } from "../projects.js";
import { loadTodos } from "../todos.js";
import { createLoginLimiter, loadAuth, verifySession, type LoginLimiter } from "./auth.js";
import { normalizePublicHosts } from "./authority.js";
import { clearWebState, isLoopback, probeHost, webLogPath, writeWebState, type WebMode, type WebState } from "./daemon.js";
import { modeFromEnv } from "./login.js";
import { allowedAuthorities } from "./origin.js";
import { describePortInUse as describePortInUseImpl, portOwner as portOwnerImpl } from "./ports.js";
import { createRequestHandler, sendJson } from "./routes.js";
import { startTodoRunner } from "./runner.js";
import {
  DEFAULT_PORT, POLL_MS, buildSnapshot, snapshotFrame,
  type ServerOptions, type Snapshot, type WebServerHandle,
} from "./snapshot.js";
import type { SseClient } from "./sse.js";

export { describePortInUse, portOwner };
export {
  DEFAULT_PORT, DEFAULT_HOST, POLL_MS, attachStream, settingsPatch, safeJsonParse,
  type Log, type StreamWiring, type DefaultsPatch, type SettingsSnapshot, type TodoView,
  type Snapshot, type ServerOptions, type WebServerHandle, type JsonBody,
} from "./snapshot.js";
export {
  loopbackAuthorities, isLoopbackAddress, isProxyForwarded, allowedAuthorities,
  hostAllowedIn, hostAllowed, originAllowedIn, hostAllowedFor, originAllowed, authorize,
  type AuthorityOptions, type AuthorizeInput, type AuthorizeResult,
} from "./origin.js";
export { renderStateMarkdown, renderLlmsTxt, type MarkdownOptions } from "./markdown.js";
export { modeFromEnv, sameControlKey, renderLoginPage, type LoginPageOptions } from "./login.js";

function portOwner(port: number): string | null {
  return portOwnerImpl(port);
}

function describePortInUse(port: number): string {
  return describePortInUseImpl(port);
}

export async function startWebServer(options: ServerOptions): Promise<WebServerHandle> {
  const requestedPort = options.port ?? DEFAULT_PORT;
  const host = options.host ?? "127.0.0.1";
  let port = requestedPort;
  const cmd = options.cmd ?? orcaCommand();
  const piCommand = options.piCommand || process.env.INTEC_PI_COMMAND || resolvePiExecutable() || "pi";
  const run = options.run;
  const log = options.log ?? (() => {});
  const pollMs = options.pollMs ?? POLL_MS;
  const now = options.now ?? (() => Date.now());
  const mode: WebMode = options.mode ?? modeFromEnv();
  const controlKey = options.controlKey ?? crypto.randomBytes(24).toString("base64url");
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
  const clients = new Set<SseClient>();
  let cachedRepos: OrcaRepo[] = [];
  let lastSerialized = "";
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const snapshot = (): Snapshot => buildSnapshot({
    home: options.home,
    cmd,
    run,
    now,
    cachedRepos,
    setCachedRepos: (repos) => { cachedRepos = repos; },
  });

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
    if (!force && frame.key === lastSerialized) return;
    lastSerialized = frame.key;
    sendFrame(frame.payload);
  }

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
      client.close("closed");
    }
    if (clients.size === 0) stopPolling();
  }

  function heartbeat(): void {
    if (clients.size === 0) return;
    pruneClients(now());
    for (const client of [...clients]) client.keepalive(": keepalive\n\n");
  }

  function startPolling(): void {
    if (pollTimer === null) {
      pollTimer = setInterval(() => broadcast(), pollMs);
      if (typeof pollTimer.unref === "function") pollTimer.unref();
    }
    if (heartbeatTimer === null) {
      heartbeatTimer = setInterval(heartbeat, heartbeatMs);
      if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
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

  const capacityMonitor = new CapacityMonitor({
    home: options.home,
    now,
    loadQueue: () => loadTodos(options.home),
    terminalsOf: (worktreePath) => listTerminalsVia(cmd, run, worktreePath),
    ...(options.capacityPidsOf ? { pidsOf: options.capacityPidsOf } : {}),
    ...(options.capacityRssMb ? { rssMb: options.capacityRssMb } : {}),
    ...(options.hostMemory ? { hostMemory: options.hostMemory } : {}),
    log,
  });
  const statsCollector = new PreviewStatsCollector();
  const capacityIntervalMs = options.capacityIntervalMs ?? CAPACITY_SAMPLE_INTERVAL_MS;
  let capacityTimer: ReturnType<typeof setInterval> | null = null;

  function broadcastCapacity(payload: CapacityPayload): void {
    if (clients.size === 0) return;
    const frame = `event: capacity\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...clients]) client.send(frame);
  }

  function startCapacitySampling(): void {
    if (capacityTimer !== null) return;
    capacityTimer = setInterval(() => {
      try {
        try {
          const running = listRunningPreviewTodoContainers();
          if (running.length > 0) statsCollector.sampleFromDocker({ containers: running, now: now() });
        } catch {
          // Docker may be unavailable in tests or offline hosts; capacity sampling continues.
        }
        broadcastCapacity(capacityMonitor.sample());
      } catch (e) {
        log(`capacity sample failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, capacityIntervalMs);
    if (typeof capacityTimer.unref === "function") capacityTimer.unref();
  }

  let todoRunner: ReturnType<typeof startTodoRunner> | null = null;

  const handleRequest = createRequestHandler({
    home: options.home,
    webRoot: options.webRoot,
    host,
    port: () => port,
    mode,
    startedAt,
    controlKey,
    cmd,
    piCommand,
    run,
    modelRun: options.modelRun,
    skillRun: options.skillRun,
    git: options.git,
    todoSend: options.todoSend,
    now,
    log,
    limiter,
    localAllowed: () => localAllowed,
    publicAllowed,
    clients,
    getLastSerialized: () => lastSerialized,
    setLastSerialized: (key) => { lastSerialized = key; },
    startPolling,
    stopPolling,
    snapshot,
    broadcast,
    capacityMonitor,
    statsCollector,
    close,
  });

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
      server.off("listening", onListening);
      if (error.code === "EADDRINUSE") reject(new Error(describePortInUse(requestedPort)));
      else reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });
  const address = server.address();
  if (address && typeof address === "object") port = address.port;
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
    ...(publicHosts.length > 0 ? { publicHosts } : {}),
  };
  writeWebState(options.home, state);

  todoRunner = options.todoRunner
    ? startTodoRunner({ home: options.home, log, settings: options.todoRunner })
    : null;

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    todoRunner?.stop();
    if (capacityTimer !== null) {
      clearInterval(capacityTimer);
      capacityTimer = null;
    }
    stopPolling();
    for (const client of [...clients]) client.close("closed");
    clients.clear();
    clearWebState(options.home, process.pid);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    });
    markClosed();
  }

  startCapacitySampling();

  return {
    port,
    host,
    url: `http://${isLoopback(host) ? host : probeHost(host)}:${port}/`,
    state,
    snapshot,
    capacity: () => capacityMonitor.peek(),
    close,
    closed,
  };
}
