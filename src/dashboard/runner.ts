import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isWithinWindow, loadTodos, type TodoTimer } from '../todos.js';
import { resolveOrcaExecutable } from '../projects.js';

/**
 * `intec web` also drives the todo queue: every 90 seconds (or the queue's own `timer`)
 * it spawns one short-lived `intec todo run` child. The queue work is kept out of this
 * process because it shells out to Orca synchronously and would freeze the dashboard
 * while an agent is dispatched.
 */

export const TODO_RUN_INTERVAL_MS = 90_000;

export type TodoChild = Pick<ChildProcess, 'stdout' | 'stderr' | 'on' | 'kill'>;

export type TodoSpawn = (
  node: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => TodoChild;

/** The `intec todo send` child: same spawn seam, plus stdin for the request text. */
export interface TodoSendChild {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  stdin: { end(text: string): void } | null;
  on(event: 'close', listener: (code: number | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
}

export type TodoSendSpawn = (
  node: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => TodoSendChild;

export interface TodoSendSettings {
  /** Test seam: replace the child process. */
  spawn?: TodoSendSpawn;
  node?: string;
  cli?: string;
  cwd?: string;
}

export interface TodoRunnerSettings {
  /** Fallback when the queue names no interval; the queue's `timer` wins on every pass. */
  intervalMs?: number;
  /** Run one pass at startup too, so a queued todo does not wait a full interval. */
  immediate?: boolean;
  /** Test seam: replace the child process. */
  spawn?: TodoSpawn;
  node?: string;
  cli?: string;
  cwd?: string;
  /** Test seam: read the schedule without touching `todos.yaml`. */
  loadTimer?: (home: string) => TodoTimer | undefined;
  /** Test seam: the clock the run window is measured against. */
  now?: () => Date;
}

export interface TodoRunnerOptions {
  home: string;
  log: (line: string) => void;
  settings?: TodoRunnerSettings;
}

export interface TodoRunner {
  /** True while a spawned pass has not exited yet. */
  readonly running: boolean;
  /** Run one pass unless the previous one is still going. */
  tick(): boolean;
  stop(): void;
}

function defaultCliPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');
}

function defaultSpawn(node: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): TodoChild {
  return spawn(node, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function defaultSendSpawn(
  node: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): TodoSendChild {
  return spawn(node, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function commandArgs(home: string, cli: string): string[] {
  const args = [cli, 'todo', 'run'];
  // The queue is per-machine, so a service for another home must name it explicitly.
  if (path.resolve(home) !== path.resolve(os.homedir())) args.push('--home', home);
  return args;
}

/** Logs one line per output line; a chunk can hold half a line, so the tail waits. */
function pipeLines(stream: NodeJS.ReadableStream | null, prefix: string, log: (line: string) => void): void {
  if (!stream) return;
  let pending = '';
  stream.setEncoding?.('utf-8');
  stream.on('data', (chunk: string | Buffer) => {
    pending += chunk.toString();
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) log(prefix + line);
  });
  stream.on('end', () => {
    if (pending.trim()) log(prefix + pending);
    pending = '';
  });
}

export interface TodoSendResult {
  code: number;
  output: string;
}

/**
 * Sends a follow-up in a child `intec todo send`, not here: an Orca launch or a
 * `--wait-submit` terminal send would block the dashboard's event loop.
 * The request goes through stdin so quoting never has to survive a shell.
 */
export function runTodoSend(
  home: string,
  id: number,
  text: string,
  settings: TodoSendSettings = {},
): Promise<TodoSendResult> {
  const node = settings.node ?? process.execPath;
  const cli = settings.cli ?? defaultCliPath();
  const spawnChild = settings.spawn ?? defaultSendSpawn;
  const cwd = settings.cwd ?? process.cwd();
  const args = [cli, 'todo', 'send', String(id), '--text-file', '-'];
  // The queue is per-machine, so a service for another home must name it explicitly.
  if (path.resolve(home) !== path.resolve(os.homedir())) args.push('--home', home);
  const orca = resolveOrcaExecutable();
  const env: NodeJS.ProcessEnv = { ...process.env, ...(orca ? { ORCA_CLI_COMMAND: orca } : {}) };

  return new Promise((resolve) => {
    let child: TodoSendChild;
    try {
      child = spawnChild(node, args, { cwd, env });
    } catch (e) {
      resolve({ code: -1, output: e instanceof Error ? e.message : String(e) });
      return;
    }
    let output = '';
    child.stdout?.on('data', (chunk: string | Buffer) => { output += chunk.toString(); });
    child.stderr?.on('data', (chunk: string | Buffer) => { output += chunk.toString(); });
    child.on('error', (e: Error) => resolve({ code: -1, output: output + e.message }));
    // `close` fires after both pipes drained, so the error text is never cut off.
    child.on('close', (code: number | null) => resolve({ code: code ?? -1, output }));
    try {
      child.stdin?.end(text);
    } catch (e) {
      resolve({ code: -1, output: output + (e instanceof Error ? e.message : String(e)) });
    }
  });
}

export function startTodoRunner(options: TodoRunnerOptions): TodoRunner {
  const settings = options.settings ?? {};
  const log = options.log;
  const node = settings.node ?? process.execPath;
  const cli = settings.cli ?? defaultCliPath();
  const spawnChild = settings.spawn ?? defaultSpawn;
  const cwd = settings.cwd ?? process.cwd();
  const readTimer = settings.loadTimer ?? ((home: string) => loadTodos(home).timer);
  const clock = settings.now ?? (() => new Date());
  const fallbackIntervalMs = settings.intervalMs ?? TODO_RUN_INTERVAL_MS;
  const args = commandArgs(options.home, cli);
  // A systemd user session often lacks ~/.local/bin, so pin the Orca executable we found.
  const orca = resolveOrcaExecutable();
  if (!orca) log('[todo] cảnh báo: không tìm thấy orca-ide trên PATH; lượt chạy có thể không thấy Orca');
  const env: NodeJS.ProcessEnv = { ...process.env, ...(orca ? { ORCA_CLI_COMMAND: orca } : {}) };

  let child: TodoChild | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastTimer: TodoTimer | undefined;
  let timerError = '';

  function tick(): boolean {
    if (stopped) return false;
    if (child) {
      log('[todo] bỏ qua lượt này: lượt trước chưa xong');
      return false;
    }
    log(`[todo] chạy ${path.basename(node)} ${args.join(' ')}`);
    let spawned: TodoChild;
    try {
      spawned = spawnChild(node, args, { cwd, env });
    } catch (e) {
      log(`[todo] không spawn được: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    child = spawned;
    const current = spawned;
    pipeLines(spawned.stdout, '[todo] ', log);
    pipeLines(spawned.stderr, '[todo] ! ', log);
    current.on('error', (e: Error) => {
      log(`[todo] lỗi tiến trình: ${e.message}`);
    });
    current.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (child === current) child = null;
      log(code === 0
        ? '[todo] lượt chạy xong'
        : `[todo] lượt chạy kết thúc với ${signal ? `signal ${signal}` : `exit code ${code ?? '?'}`}`);
    });
    return true;
  }

  /** A queue that cannot be read keeps the last known schedule; the pass itself reports the error. */
  function currentTimer(): TodoTimer | undefined {
    try {
      lastTimer = readTimer(options.home);
      timerError = '';
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message !== timerError) log(`[todo] không đọc được lịch chạy: ${message}`);
      timerError = message;
    }
    return lastTimer;
  }

  function schedule(delayMs: number): void {
    if (stopped) return;
    timer = setTimeout(step, delayMs);
    // The HTTP server keeps the process alive; this timer must never be the reason it stays.
    if (typeof timer.unref === 'function') timer.unref();
  }

  /** The queue's interval wins; the settings value is only the fallback. */
  function intervalMsOf(config: TodoTimer | undefined): number {
    return config?.intervalSeconds ? config.intervalSeconds * 1000 : fallbackIntervalMs;
  }

  /**
   * One turn: read the schedule, dispatch only inside the run window, then rearm from the
   * same reading. Re-reading here is what makes `intec todo timer set` take effect on the
   * next turn without restarting the service.
   */
  function step(): void {
    timer = null;
    if (stopped) return;
    const config = currentTimer();
    try {
      const window = config?.window;
      if (window && !isWithinWindow(window, clock())) {
        // Nothing is dispatched outside the window, so a queued todo keeps its state.
        log(`[todo] outside the run window ${window}`);
      } else {
        tick();
      }
    } catch (e) {
      // A turn that throws must never stop the loop: re-arm below and keep the service alive.
      log(`[todo] lượt chạy lỗi: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      schedule(intervalMsOf(config));
    }
  }

  // A pass runs at startup unless the caller asked for one interval of delay first.
  if (settings.immediate === false) schedule(intervalMsOf(currentTimer()));
  else step();

  return {
    get running() {
      return child !== null;
    },
    tick,
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (child) log('[todo] đang dừng: lượt chạy hiện tại sẽ tự kết thúc');
    },
  };
}
