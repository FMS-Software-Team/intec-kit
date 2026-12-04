import fs from 'node:fs';
import path from 'node:path';

/**
 * Single-holder lock via O_CREAT|O_EXCL, shared by the todo queue and the web server
 * so two commands never mutate the same per-machine state at once.
 */
export interface LockOptions {
  /** Message tail after the lock path; explains how to recover from a crash. */
  hint?: string;
  /** Scopes the message, e.g. `intec todo`; the web server keeps a separate lock. */
  label?: string;
  /** Reclaim the lock when it still names a process that no longer exists. */
  stealIfDead?: boolean;
  /**
   * Where the "broke lock" line goes; stderr by default, because a lock left behind by a
   * killed run is worth one visible line instead of a silent recovery.
   */
  log?: (line: string) => void;
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function holderPid(file: string): number | null {
  try {
    const pid = Number(fs.readFileSync(file, 'utf-8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Creates `file` exclusively and writes the holder pid; returns the release function. */
export function acquireFileLock(file: string, options: LockOptions = {}): () => void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const hint = options.hint ?? 'delete the file only if that command crashed';
  const label = options.label ?? 'intec';
  const say = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const create = (): number => fs.openSync(file, 'wx', 0o600);
  let fd: number;
  try {
    fd = create();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const pid = holderPid(file);
    // An unreadable lock keeps the old behaviour: never guess whose it is, ask a person instead.
    if (!options.stealIfDead || pid === null || alive(pid)) {
      const who = pid === null ? ' (the lock file names no pid)' : ` (pid ${pid})`;
      throw new Error(`another ${label} command holds ${file}${who}; retry in a moment (${hint})`);
    }
    fs.rmSync(file, { force: true });
    say(`broke lock held by dead pid ${pid}`);
    try {
      fd = create();
    } catch (retry) {
      if ((retry as NodeJS.ErrnoException).code !== 'EEXIST') throw retry;
      throw new Error(`another ${label} command holds ${file}; retry in a moment (${hint})`);
    }
  }
  fs.writeSync(fd, `${process.pid}\n`);
  fs.closeSync(fd);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fs.rmSync(file, { force: true });
  };
}
