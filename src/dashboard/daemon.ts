import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadAuth } from './auth.js';
import { describePortInUse } from './ports.js';

/**
 * Background lifecycle for `intec web`: one process per home, a state file that names it,
 * and a control endpoint so a clean shutdown is the normal path instead of a signal.
 */

export type WebMode = 'foreground' | 'detached' | 'service';

export interface WebState {
  version: 1;
  pid: number;
  port: number;
  host: string;
  mode: WebMode;
  /** Random per-start value; only the same user can read it, because the file is 0600. */
  controlKey: string;
  startedAt: string;
  logPath: string;
  /** Authorities a tunnel forwards for; absent when the server is loopback-only. */
  publicHosts?: string[];
}

export const HEALTH_PATH = '/healthz';
export const CONTROL_SHUTDOWN_PATH = '/api/_control/shutdown';
export const CONTROL_HEADER = 'x-intec-control';
export const START_TIMEOUT_MS = 15_000;
export const STOP_TIMEOUT_MS = 10_000;

export type Log = (line: string) => void;

export function intecStateDir(home: string): string {
  return path.join(home, '.local', 'state', 'intec');
}

export function webStatePath(home: string): string {
  return path.join(intecStateDir(home), 'web.json');
}

export function webLogPath(home: string): string {
  return path.join(intecStateDir(home), 'web.log');
}

export function webLockPath(home: string): string {
  return path.join(intecStateDir(home), 'web.lock');
}

export function readWebState(home: string): WebState | null {
  const file = webStatePath(home);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<WebState>;
    if (typeof raw.pid !== 'number' || typeof raw.port !== 'number' || typeof raw.host !== 'string') return null;
    const publicHosts = Array.isArray(raw.publicHosts)
      ? raw.publicHosts.filter((value): value is string => typeof value === 'string' && value.trim() !== '')
      : [];
    return {
      version: 1,
      pid: raw.pid,
      port: raw.port,
      host: raw.host,
      mode: raw.mode === 'detached' || raw.mode === 'service' ? raw.mode : 'foreground',
      controlKey: typeof raw.controlKey === 'string' ? raw.controlKey : '',
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
      logPath: typeof raw.logPath === 'string' ? raw.logPath : webLogPath(home),
      ...(publicHosts.length > 0 ? { publicHosts } : {}),
    };
  } catch {
    return null;
  }
}

/** 0600 and atomic, so a half-written state file never looks like a running server. */
export function writeWebState(home: string, state: WebState): string {
  const file = webStatePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/** Only the process that owns the state may clear it, so a slow stop cannot erase a fresh start. */
export function clearWebState(home: string, pid?: number): void {
  const file = webStatePath(home);
  if (pid !== undefined) {
    const state = readWebState(home);
    if (state && state.pid !== pid) return;
  }
  fs.rmSync(file, { force: true });
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A wildcard bind is reachable on loopback, which is the address a local probe should use. */
export function probeHost(host: string): string {
  if (host === '0.0.0.0' || host === '' || host === '*') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '::1';
  return host;
}

export function isLoopback(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return value === '127.0.0.1' || value === 'localhost' || value === '::1';
}

export interface HealthReply {
  ok: boolean;
  pid: number | null;
  port: number | null;
}

export function fetchHealth(port: number, host: string, timeoutMs = 1000): Promise<HealthReply> {
  const address = probeHost(host);
  return new Promise((resolve) => {
    const req = http.request({
      host: address,
      port,
      path: HEALTH_PATH,
      method: 'GET',
      timeout: timeoutMs,
      headers: { host: `${isLoopback(address) ? '127.0.0.1' : address}:${port}` },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        let body: { pid?: unknown; port?: unknown } = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as typeof body;
        } catch {
          body = {};
        }
        resolve({
          ok: res.statusCode === 200,
          pid: typeof body.pid === 'number' ? body.pid : null,
          port: typeof body.port === 'number' ? body.port : null,
        });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, pid: null, port: null });
    });
    req.on('error', () => resolve({ ok: false, pid: null, port: null }));
    req.end();
  });
}

export async function waitForHealthy(
  port: number,
  host: string,
  timeoutMs = START_TIMEOUT_MS,
  intervalMs = 200,
): Promise<HealthReply> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = await fetchHealth(port, host);
    if (reply.ok) return reply;
    if (Date.now() >= deadline) return reply;
    await sleep(intervalMs);
  }
}

/** True only once the process is gone and nothing answers on its port. */
export async function waitForStopped(
  state: WebState,
  timeoutMs = STOP_TIMEOUT_MS,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!pidAlive(state.pid)) {
      const health = await fetchHealth(state.port, state.host);
      return !(health.ok && health.pid === state.pid);
    }
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

/** A real timer, so a waiting CLI stays alive until the wait finishes. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Ask the server to close itself; the control key proves the caller read the state file. */
export function requestShutdown(state: WebState, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const address = probeHost(state.host);
    const req = http.request({
      host: address,
      port: state.port,
      path: CONTROL_SHUTDOWN_PATH,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        host: `${isLoopback(address) ? '127.0.0.1' : address}:${state.port}`,
        [CONTROL_HEADER]: state.controlKey,
        'content-length': 0,
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

export interface StartOptions {
  home: string;
  port: number;
  host: string;
  /** Public authorities carried into the child so a detached start keeps the same allowlist. */
  publicHosts?: string[];
  cli?: string;
  node?: string;
  timeoutMs?: number;
  log?: Log;
}

export interface StartResult {
  state: WebState;
  url: string;
}

function defaultCliPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');
}

/** Log tail used when a spawned server dies before it answers on /healthz. */
export function readLogTail(home: string, lines = 20, file = webLogPath(home)): string {
  if (!fs.existsSync(file)) return '';
  const text = fs.readFileSync(file, 'utf-8');
  return text.split('\n').slice(-lines).join('\n').trim();
}

/**
 * Spawns the CLI in the foreground mode detached from this terminal, then returns only
 * after /healthz answers; a child that dies leaves its log tail in the error.
 */
export async function startDetached(options: StartOptions): Promise<StartResult> {
  const log = options.log ?? (() => {});
  const existing = readWebState(options.home);
  if (existing) {
    if (pidAlive(existing.pid)) {
      throw new Error(`intec web is already running (pid ${existing.pid}, ${existing.host}:${existing.port}, mode ${existing.mode})`);
    }
    clearWebState(options.home, existing.pid);
  }
  if (!loadAuth(options.home)) {
    throw new Error('chưa đặt mật khẩu cho intec web; chạy `intec web passwd` trước khi start');
  }
  const busy = await fetchHealth(options.port, options.host);
  if (busy.ok) {
    throw new Error(`port ${options.port} already answers ${HEALTH_PATH} (pid ${busy.pid ?? 'không rõ'}); không tự đổi port`);
  }
  if (await portListening(options.port, options.host)) {
    throw new Error(describePortInUse(options.port));
  }

  const logFile = webLogPath(options.home);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a', 0o600);
  const args = [options.cli ?? defaultCliPath(), 'web', '--port', String(options.port), '--host', options.host];
  for (const authority of options.publicHosts ?? []) args.push('--public-host', authority);
  if (path.resolve(options.home) !== path.resolve(os.homedir())) args.push('--home', options.home);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(options.node ?? process.execPath, args, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, INTEC_WEB_MODE: 'detached' },
    });
  } finally {
    fs.closeSync(fd);
  }
  child.unref();
  const pid = child.pid;
  if (!pid) throw new Error(`không spawn được intec web (xem ${logFile})`);
  child.on('error', (e) => log(`intec web child error: ${e.message}`));

  const reply = await waitForHealthy(options.port, options.host, options.timeoutMs ?? START_TIMEOUT_MS);
  const state = readWebState(options.home);
  if (!reply.ok || !state || state.pid !== pid) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
    const detail = reply.ok && state ? `healthz trả pid ${reply.pid}, state ghi pid ${state.pid}` : 'không thấy /healthz trả 200';
    const tail = readLogTail(options.home, 20);
    throw new Error(`intec web start thất bại: ${detail} trong ${options.timeoutMs ?? START_TIMEOUT_MS}ms (log: ${logFile})${tail ? `\n${tail}` : ''}`);
  }
  return { state, url: `http://${isLoopback(options.host) ? options.host : displayHost(options.host)}:${options.port}/` };
}

/** The address a human should open when the server binds a wildcard. */
export function displayHost(host: string): string {
  if (host === '0.0.0.0' || host === '*' || host === '') return os.hostname();
  if (host === '::' || host === '[::]') return os.hostname();
  return host;
}

export function portListening(port: number, host: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: probeHost(host) });
    const done = (value: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export interface StopResult {
  stopped: boolean;
  method: 'control' | 'signal' | 'none';
  state: WebState | null;
}

/** Control endpoint first, signal second; both wait until the port is actually free. */
export async function stopDetached(options: {
  home: string;
  timeoutMs?: number;
  log?: Log;
}): Promise<StopResult> {
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? STOP_TIMEOUT_MS;
  const state = readWebState(options.home);
  if (!state) return { stopped: false, method: 'none', state: null };
  if (!pidAlive(state.pid)) {
    clearWebState(options.home, state.pid);
    return { stopped: true, method: 'none', state };
  }
  let method: StopResult['method'] = 'control';
  if (!(await requestShutdown(state))) {
    method = 'signal';
    log(`control endpoint không phản hồi; gửi SIGTERM tới pid ${state.pid}`);
    try {
      process.kill(state.pid, 'SIGTERM');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
  }
  if (await waitForStopped(state, timeoutMs)) {
    clearWebState(options.home, state.pid);
    return { stopped: true, method, state };
  }
  log(`pid ${state.pid} không thoát sau ${timeoutMs}ms; gửi SIGKILL`);
  try {
    process.kill(state.pid, 'SIGKILL');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
  }
  const stopped = await waitForStopped(state, 3000);
  if (stopped) clearWebState(options.home, state.pid);
  return { stopped, method: 'signal', state };
}

export interface StatusResult {
  state: WebState | null;
  healthy: boolean;
  detail: string;
}

export async function daemonStatus(home: string): Promise<StatusResult> {
  const state = readWebState(home);
  if (!state) return { state: null, healthy: false, detail: 'không có state file — intec web chưa được start' };
  const alive = pidAlive(state.pid);
  const health = await fetchHealth(state.port, state.host);
  if (!alive) {
    return { state, healthy: false, detail: `state ghi pid ${state.pid} nhưng process đã chết (file cũ, chạy lại start để dọn)` };
  }
  if (!health.ok) {
    return { state, healthy: false, detail: `pid ${state.pid} còn sống nhưng ${HEALTH_PATH} không trả 200` };
  }
  if (health.pid !== null && health.pid !== state.pid) {
    return { state, healthy: false, detail: `port ${state.port} do pid ${health.pid} phục vụ, không phải pid ${state.pid}` };
  }
  return { state, healthy: true, detail: `đang chạy (pid ${state.pid})` };
}

export function readLog(home: string, lines = 50, file = webLogPath(home)): string {
  if (!fs.existsSync(file)) throw new Error(`chưa có log tại ${file}; intec web chưa được start`);
  const all = fs.readFileSync(file, 'utf-8').split('\n');
  if (all.length > 0 && all[all.length - 1] === '') all.pop();
  return all.slice(-lines).join('\n');
}

/** Polls the log file for appends, because the server may live in another process. */
export function followLog(file: string, onLine: (line: string) => void): () => void {
  let offset = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const timer = setInterval(() => {
    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size < offset) offset = 0;
    if (size === offset) return;
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(size - offset);
      const read = fs.readSync(fd, buffer, 0, buffer.length, offset);
      offset += read;
      onLine(buffer.toString('utf-8', 0, read));
    } finally {
      fs.closeSync(fd);
    }
  }, 400);
  return () => clearInterval(timer);
}
