import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setPassword } from '../src/dashboard/auth.js';
import {
  HEALTH_PATH, clearWebState, daemonStatus, fetchHealth, followLog, pidAlive, portListening,
  probeHost, readLog, readWebState, startDetached, stopDetached, waitForHealthy, webLogPath,
  webStatePath, writeWebState, type WebState,
} from '../src/dashboard/daemon.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const built = fs.existsSync(CLI);

let home: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-web-life-'));
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  const state = readWebState(home);
  if (state && pidAlive(state.pid)) {
    try {
      process.kill(state.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function seedState(overrides: Partial<WebState> = {}): WebState {
  // Default to a pid that cannot exist, so a leftover state never makes afterEach kill the worker.
  const state: WebState = {
    version: 1,
    pid: 999_999_999,
    port: 9,
    host: '127.0.0.1',
    mode: 'detached',
    controlKey: 'test-control-key',
    startedAt: new Date().toISOString(),
    logPath: webLogPath(home),
    ...overrides,
  };
  writeWebState(home, state);
  return state;
}

describe('state file', () => {
  it('round-trips and stays readable only by the user', () => {
    const state = seedState();
    expect(readWebState(home)).toEqual(state);
    expect(fs.statSync(webStatePath(home)).mode & 0o777).toBe(0o600);
  });

  it('treats a corrupt state file as absent', () => {
    fs.mkdirSync(path.dirname(webStatePath(home)), { recursive: true });
    fs.writeFileSync(webStatePath(home), '{not json');
    expect(readWebState(home)).toBeNull();
  });

  it('clears only for the pid that owns the file', () => {
    seedState({ pid: process.pid });
    clearWebState(home, process.pid + 1);
    expect(readWebState(home)).not.toBeNull();
    clearWebState(home, process.pid);
    expect(readWebState(home)).toBeNull();
  });

  it('maps a wildcard bind to a probe address', () => {
    expect(probeHost('0.0.0.0')).toBe('127.0.0.1');
    expect(probeHost('::')).toBe('::1');
    expect(probeHost('192.168.1.5')).toBe('192.168.1.5');
  });

  it('reports no health when nothing listens', async () => {
    const port = await freePort();
    expect(await fetchHealth(port, '127.0.0.1', 300)).toMatchObject({ ok: false });
    expect(await portListening(port, '127.0.0.1')).toBe(false);
  });
});

describe.skipIf(!built)('detached process', () => {
  it('starts, reports health, refuses a second start, then stops cleanly', async () => {
    setPassword(home, 'lifecycle-password');
    const port = await freePort();
    const started = await startDetached({ home, port, host: '127.0.0.1', cli: CLI });
    expect(started.state.pid).toBeGreaterThan(0);
    expect(pidAlive(started.state.pid)).toBe(true);
    expect((await fetchHealth(port, '127.0.0.1')).ok).toBe(true);
    expect((await daemonStatus(home)).healthy).toBe(true);

    await expect(startDetached({ home, port, host: '127.0.0.1', cli: CLI }))
      .rejects.toThrow(/already running/);

    const stopped = await stopDetached({ home });
    expect(stopped).toMatchObject({ stopped: true, method: 'control' });
    expect(readWebState(home)).toBeNull();
    expect(pidAlive(started.state.pid)).toBe(false);
    expect(await fetchHealth(port, '127.0.0.1', 300)).toMatchObject({ ok: false });
    expect(await portListening(port, '127.0.0.1')).toBe(false);
  }, 40_000);

  it('writes a log the logs command can read', async () => {
    setPassword(home, 'lifecycle-password');
    const port = await freePort();
    const started = await startDetached({ home, port, host: '127.0.0.1', cli: CLI });
    expect(started.state.logPath).toBe(webLogPath(home));
    const text = readLog(home, 20);
    expect(text).toContain('listening on');
    expect(text).toContain(`${port}`);
    await stopDetached({ home });
  }, 40_000);

  it('refuses a port somebody else already owns', async () => {
    setPassword(home, 'lifecycle-password');
    const sockets = new Set<net.Socket>();
    const blocker = net.createServer((socket) => {
      sockets.add(socket);
    });
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const address = blocker.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await expect(startDetached({ home, port, host: '127.0.0.1', cli: CLI }))
        .rejects.toThrow(new RegExp(`port ${port} is already in use`));
    } finally {
      // The probes above leave half-open sockets; destroy them so close() can settle.
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  }, 20_000);

  it('refuses to start without a password', async () => {
    const port = await freePort();
    await expect(startDetached({ home, port, host: '127.0.0.1', cli: CLI }))
      .rejects.toThrow(/passwd/);
  }, 20_000);

  it('falls back to a signal when the process ignores the control endpoint', async () => {
    const port = await freePort();
    // A real process that answers nothing: exactly the "hung server" case.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(child);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const state = seedState({ pid: child.pid ?? 0, port, controlKey: 'nobody-knows-this' });

    const stopped = await stopDetached({ home, timeoutMs: 5000 });
    expect(stopped.stopped).toBe(true);
    expect(stopped.method).toBe('signal');
    expect(pidAlive(state.pid)).toBe(false);
  }, 20_000);

  it('reuses the O_EXCL lock so a second foreground server on the same home exits', async () => {
    setPassword(home, 'lifecycle-password');
    const port = await freePort();
    const first = await startDetached({ home, port, host: '127.0.0.1', cli: CLI });
    const otherPort = await freePort();
    const second = spawn(process.execPath, [CLI, 'web', '--port', String(otherPort), '--home', home], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(second);
    const exit = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      let stderr = '';
      second.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf-8');
      });
      second.on('exit', (code) => resolve({ code, stderr }));
    });
    expect(exit.code).toBe(1);
    expect(exit.stderr).toMatch(/another intec web command holds/);
    await stopDetached({ home });
    expect(pidAlive(first.state.pid)).toBe(false);
  }, 40_000);
});

describe('helpers', () => {
  it('follows a log file by appending only new bytes', async () => {
    const file = path.join(home, 'tail.log');
    fs.writeFileSync(file, 'first\n');
    const seen: string[] = [];
    const stop = followLog(file, (chunk) => seen.push(chunk));
    fs.appendFileSync(file, 'second\n');
    await new Promise((resolve) => setTimeout(resolve, 700));
    stop();
    expect(seen.join('')).toContain('second');
    expect(seen.join('')).not.toContain('first');
  });

  it('reads the last N lines and complains when the log is missing', () => {
    const file = path.join(home, 'lines.log');
    fs.writeFileSync(file, `${['a', 'b', 'c', 'd'].join('\n')}\n`);
    expect(readLog(home, 2, file)).toBe('c\nd');
    expect(() => readLog(home, 2, path.join(home, 'missing.log'))).toThrow(/chưa có log/);
  });

  it('reports a stale pid instead of pretending the server is up', async () => {
    const port = await freePort();
    seedState({ pid: 999_999_999, port });
    const status = await daemonStatus(home);
    expect(status.healthy).toBe(false);
    expect(status.detail).toMatch(/đã chết/);
  });

  it('waits for health with a bounded timeout', async () => {
    const port = await freePort();
    const reply = await waitForHealthy(port, '127.0.0.1', 300, 50);
    expect(reply.ok).toBe(false);
    expect(HEALTH_PATH).toBe('/healthz');
  });
});

describe('public hosts in the state file', () => {
  it('round-trips and stays absent when no authority was given', () => {
    const state = seedState({ publicHosts: ['intec.example.com'] });
    expect(readWebState(home)).toEqual(state);
    const plain = seedState({ pid: 999_999_998 });
    expect(readWebState(home)).not.toHaveProperty('publicHosts');
    expect(plain.pid).toBe(999_999_998);
  });
});

describe.skipIf(!built)('detached start with --public-host', () => {
  it('carries the authority into the child and keeps it across a restart', async () => {
    setPassword(home, 'lifecycle-password');
    const port = await freePort();
    const started = await startDetached({
      home,
      port,
      host: '127.0.0.1',
      cli: CLI,
      publicHosts: ['intec.example.com'],
    });
    // The only way the child can know this is the argv `startDetached` built.
    expect(started.state.publicHosts).toEqual(['intec.example.com']);
    expect(readWebState(home)?.publicHosts).toEqual(['intec.example.com']);

    // `restart` names no authority, so it must reuse the one recorded before the stop cleared it.
    const otherPort = await freePort();
    const restart = spawn(process.execPath, [CLI, 'web', 'restart', '--port', String(otherPort), '--home', home], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(restart);
    let stderr = '';
    restart.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });
    const code = await new Promise<number | null>((resolve) => {
      restart.on('exit', (value) => resolve(value));
    });
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const after = readWebState(home);
    expect(after?.publicHosts).toEqual(['intec.example.com']);
    expect(after?.port).toBe(otherPort);
    // The restarted server still accepts that public host and nothing else.
    const reply = await fetch(`http://127.0.0.1:${otherPort}/login`, {
      headers: { host: 'intec.example.com' },
    });
    expect(reply.status).toBe(200);
    await stopDetached({ home });
  }, 90_000);
});
