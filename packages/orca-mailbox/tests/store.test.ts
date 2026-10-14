import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { MailboxStore } from '../src/store.js';

/**
 * Consumer-boundary tests for MailboxStore: durable state/journal privacy,
 * and cross-process lock behavior around the reclaim gate. Stale and dead
 * artifacts are produced by real child processes (or OS-proven dead pids)
 * so liveness is proven, never simulated in-process. Gate residues are
 * built on disk as a crashed peer would leave them — the tests exercise
 * recovery, not internal naming guarantees.
 */
// Compile only the exercised production module with the existing dev compiler;
// plain ESM child processes then work on the package's Node >=20 baseline.
const STORE_JS = ts.transpileModule(
  fs.readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } },
).outputText;

const RACER_SCRIPT = `
const { MailboxStore } = await import(process.env.STORE_URL);
const fs = await import('node:fs');
const store = new MailboxStore(process.env.DIR);
await store.withLock(async () => {
  let holderAlive = false;
  if (process.env.HOLDER_PID) {
    try {
      process.kill(Number(process.env.HOLDER_PID), 0);
      holderAlive = true;
    } catch {
      holderAlive = false;
    }
  }
  fs.appendFileSync(process.env.MARKERS, JSON.stringify({ id: process.env.ID, holderAlive }) + '\\n');
});
`;

const HOLDER_SCRIPT = `
const { MailboxStore } = await import(process.env.STORE_URL);
const store = new MailboxStore(process.env.DIR);
await store.withLock(async () => {
  process.stdout.write('locked\\n');
  process.stdin.resume();
  await new Promise((resolve) => process.stdin.once('end', resolve));
});
`;

// Real crash: SIGKILL inside the lock leaves .lock/pid with a dead pid.
const CRASH_SCRIPT = `
const { MailboxStore } = await import(process.env.STORE_URL);
const store = new MailboxStore(process.env.DIR);
await store.withLock(async () => {
  process.kill(process.pid, 'SIGKILL');
});
`;

let tmp: string;
let dir: string;
let storeUrl: string;
const spawned: ChildProcess[] = [];
const childStderr = new Map<ChildProcess, string>();
const workers: Worker[] = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mailbox-store-'));
  dir = path.join(tmp, 'actor');
  const module = path.join(tmp, 'store.mjs');
  fs.writeFileSync(module, STORE_JS);
  storeUrl = pathToFileURL(module).href;
});

afterEach(async () => {
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
  for (const worker of workers) await worker.terminate();
  workers.length = 0;
  spawned.length = 0;
  childStderr.clear();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function run(script: string, name: string, env: Record<string, string> = {}): ChildProcess {
  const file = path.join(tmp, `${name}-${randomUUID()}.mjs`);
  fs.writeFileSync(file, script);
  const child = spawn(process.execPath, [file], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, STORE_URL: storeUrl, DIR: dir, ...env },
  });
  spawned.push(child);
  child.stderr?.on('data', (d) => {
    childStderr.set(child, (childStderr.get(child) ?? '') + String(d));
  });
  return child;
}

function waitFor(child: ChildProcess, expected: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let buffered = '';
    const cleanup = () => {
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
    };
    const onData = (data: Buffer) => {
      buffered += String(data);
      if (buffered.includes(expected)) {
        cleanup();
        resolve();
      }
    };
    const onExit = () => {
      cleanup();
      reject(new Error(
        `child exited before emitting ${JSON.stringify(expected)}; stdout=${JSON.stringify(buffered)} stderr=${childStderr.get(child) ?? ''}`,
      ));
    };
    child.stdout?.on('data', onData);
    child.on('exit', onExit);
  });
}

async function exitCode(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  const [code] = await once(child, 'exit');
  return code;
}

/** Pid that is provably gone: the child was already reaped by spawnSync. */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
}

function markersFile(): string {
  return path.join(tmp, 'markers.jsonl');
}

function readMarkers(): { id: string; holderAlive: boolean }[] {
  const file = markersFile();
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}


describe('cross-process lock serialization', () => {
  it('serializes same-process callers FIFO within one store dir', async () => {
    const store = new MailboxStore(dir);
    const order: string[] = [];
    const first = store.withLock(async () => {
      order.push('first');
    });
    const second = store.withLock(async () => {
      order.push('second');
    });
    const third = store.withLock(async () => {
      order.push('third');
    });
    await Promise.all([first, second, third]);
    expect(order).toEqual(['first', 'second', 'third']);
  });

  it("keeps a live holder's lock while contenders wait; none run while it is alive", async () => {
    const holder = run(HOLDER_SCRIPT, 'holder');
    await waitFor(holder, 'locked');
    const holderPid = holder.pid;
    if (holderPid === undefined) throw new Error('holder child has no pid');

    const markers = markersFile();
    const racers = [
      run(RACER_SCRIPT, 'racer-a', { ID: 'a', MARKERS: markers, HOLDER_PID: String(holderPid) }),
      run(RACER_SCRIPT, 'racer-b', { ID: 'b', MARKERS: markers, HOLDER_PID: String(holderPid) }),
    ];
    // Several lock-poll intervals: enough for a broken implementation to
    // steal the lock and write a marker; a correct one is still queued.
    await delay(250);
    expect(readMarkers()).toEqual([]);
    expect(fs.readFileSync(path.join(dir, '.lock', 'pid'), 'utf8').trim()).toBe(String(holderPid));

    holder.stdin?.end();
    expect(await exitCode(holder)).toBe(0);
    for (const racer of racers) {
      expect(await exitCode(racer), childStderr.get(racer)).toBe(0);
    }
    const ran = readMarkers();
    expect(ran.map((r) => r.id).sort()).toEqual(['a', 'b']);
    // No contender entered the critical section while the holder lived.
    expect(ran.every((r) => !r.holderAlive)).toBe(true);
    expect(fs.readdirSync(dir).filter((d) => d.includes('lock'))).toEqual([]);
  });

  it('lets simultaneous reclaimers of a crashed holder serialize without overlap or residue', async () => {
    const crasher = run(CRASH_SCRIPT, 'crasher');
    await once(crasher, 'exit');
    // SIGKILL inside withLock: .lock/pid remains with a provably dead pid.
    expect(fs.readFileSync(path.join(dir, '.lock', 'pid'), 'utf8').trim()).toBe(String(crasher.pid));

    const markers = markersFile();
    const ids = ['a', 'b', 'c'];
    const racers = ids.map((id) => run(RACER_SCRIPT, `racer-${id}`, { ID: id, MARKERS: markers }));
    for (const racer of racers) {
      expect(await exitCode(racer), childStderr.get(racer)).toBe(0);
    }
    expect(readMarkers().map((r) => r.id).sort()).toEqual(ids);
    // Exactly one reaper won; no salvage dir or gate residue survives.
    expect(fs.readdirSync(dir).filter((d) => d.includes('lock'))).toEqual([]);
  });
});

describe('reclaim gate recovery', () => {
  it('recovers an empty gate abandoned before its owner file was written', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const gate = path.join(dir, '.lock-reclaim');
    fs.mkdirSync(gate, { mode: 0o700 });
    // Past the mkdir→owner-file grace window: an interrupted reaper's residue.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(gate, old, old);
    const store = new MailboxStore(dir);
    await expect(store.withLock(async () => 'claimed')).resolves.toBe('claimed');
    expect(fs.existsSync(gate)).toBe(false);
  });

  it('reaps a dead owner file and a stale lock together in one pass', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const dead = deadPid();
    fs.mkdirSync(path.join(dir, '.lock'), { mode: 0o700 });
    fs.writeFileSync(path.join(dir, '.lock', 'pid'), String(dead), { mode: 0o600 });
    const gate = path.join(dir, '.lock-reclaim');
    fs.mkdirSync(gate, { mode: 0o700 });
    fs.writeFileSync(path.join(gate, `owner-${dead}-${randomUUID()}`), '', { mode: 0o600 });
    const store = new MailboxStore(dir);
    await expect(store.withLock(async () => 'claimed')).resolves.toBe('claimed');
    expect(fs.readdirSync(dir).filter((d) => d.includes('lock'))).toEqual([]);
  });

  it('waits for a live gate owner without erasing it, then self-heals after its exit', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const gate = path.join(dir, '.lock-reclaim');
    fs.mkdirSync(gate, { mode: 0o700 });
    const owner = spawn(
      process.execPath,
      ['-e', "process.stdin.resume(); process.stdin.once('end', () => process.exit(0))"],
      { stdio: ['pipe', 'ignore', 'ignore'] },
    );
    spawned.push(owner);
    const ownerPid = owner.pid;
    if (ownerPid === undefined) throw new Error('gate-owner child has no pid');
    const ownerFile = path.join(gate, `owner-${ownerPid}-${randomUUID()}`);
    fs.writeFileSync(ownerFile, '', { mode: 0o600 });

    const store = new MailboxStore(dir);
    let settled = false;
    const claim = store.withLock(async () => {
      settled = true;
      return 'claimed';
    });
    try {
      // Several poll intervals: a live owner must never be unlinked or
      // claimed over; a broken implementation would settle or erase it.
      await delay(150);
      expect(settled).toBe(false);
      expect(fs.existsSync(ownerFile)).toBe(true);
    } finally {
      owner.stdin?.end();
    }
    await once(owner, 'exit');
    await expect(claim).resolves.toBe('claimed');
    expect(fs.existsSync(ownerFile)).toBe(false);
    expect(fs.existsSync(gate)).toBe(false);
  });

  it('never harvests a gate owned by another live thread with the same process PID', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const gate = path.join(dir, '.lock-reclaim');
    const ownerFile = path.join(gate, `owner-${process.pid}-${randomUUID()}`);
    const owner = new Worker(`
      const fs = require('node:fs');
      const { parentPort, workerData } = require('node:worker_threads');
      fs.mkdirSync(workerData.gate, { mode: 0o700 });
      fs.writeFileSync(workerData.ownerFile, '', { mode: 0o600, flag: 'wx' });
      parentPort.postMessage('held');
      parentPort.once('message', () => {
        fs.unlinkSync(workerData.ownerFile);
        fs.rmdirSync(workerData.gate);
        parentPort.close();
      });
    `, { eval: true, workerData: { gate, ownerFile } });
    workers.push(owner);
    await once(owner, 'message');
    let entered = false;
    const claim = new MailboxStore(dir).withLock(async () => { entered = true; });
    try {
      await delay(150);
      expect(entered).toBe(false);
      expect(fs.existsSync(ownerFile)).toBe(true);
    } finally {
      owner.postMessage('release');
      await claim;
    }
  });

  it('fails closed on a legacy file gate, naming the path and never deleting it', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const gate = path.join(dir, '.lock-reclaim');
    // The pre-fix gate shape: a plain file containing a pid.
    fs.writeFileSync(gate, String(process.pid), { mode: 0o600 });
    const store = new MailboxStore(dir);
    let error: unknown;
    try {
      await store.withLock(async () => 'unreachable');
    } catch (e) {
      error = e;
    }
    expect(String(error)).toContain(gate);
    expect(fs.readFileSync(gate, 'utf8')).toBe(String(process.pid));
  });

  it('fails closed on foreign gate entries and a symlinked gate, preserving every artifact', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const gate = path.join(dir, '.lock-reclaim');
    const store = new MailboxStore(dir);
    const attempt = async (): Promise<unknown> => {
      try {
        await store.withLock(async () => 'unreachable');
        return undefined;
      } catch (e) {
        return e;
      }
    };

    fs.mkdirSync(gate, { mode: 0o700 });
    const foreign = path.join(gate, 'stray-state.tmp');
    fs.writeFileSync(foreign, 'x');
    expect(String(await attempt())).toContain(foreign);
    expect(fs.existsSync(foreign)).toBe(true);

    // An owner-shaped name that is not a regular file is equally foreign.
    fs.unlinkSync(foreign);
    const bogus = path.join(gate, `owner-123-${randomUUID()}`);
    fs.mkdirSync(bogus);
    expect(String(await attempt())).toContain(bogus);
    expect(fs.existsSync(bogus)).toBe(true);

    fs.rmSync(gate, { recursive: true });
    const real = path.join(tmp, 'elsewhere');
    fs.mkdirSync(real);
    fs.symlinkSync(real, gate);
    expect(String(await attempt())).toContain(gate);
    expect(fs.lstatSync(gate).isSymbolicLink()).toBe(true);
  });
});
