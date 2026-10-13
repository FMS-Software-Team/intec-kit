import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { CommandResult } from './types.js';

const MAX_OUTPUT_BYTES = 512 * 1024;
const KILL_GRACE_MS = 1_000;
const WINDOWS = process.platform === 'win32';

class BoundedBuffer {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private truncated = false;

  push(chunk: Buffer): void {
    if (this.truncated) return;
    const remaining = MAX_OUTPUT_BYTES - this.bytes;
    if (chunk.length <= remaining) {
      this.chunks.push(chunk);
      this.bytes += chunk.length;
    } else {
      if (remaining > 0) {
        this.chunks.push(chunk.subarray(0, remaining));
        this.bytes += remaining;
      }
      this.truncated = true;
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (WINDOWS) return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve an executable the way a bare spawn() would: absolute or relative
 * path containing a separator is checked directly; a bare name searches PATH.
 * Returns the resolved absolute path, or undefined when nothing executable
 * matches. Never throws.
 */
export function resolveExecutable(name: string, cwd?: string): string | undefined {
  if (!name) return undefined;
  const extensions = WINDOWS ? ['.exe', '.cmd', '.bat', ''] : [''];
  const withExtensions = (base: string): string | undefined => {
    for (const ext of extensions) {
      const candidate = ext ? base + ext : base;
      if (isExecutableFile(candidate)) return candidate;
    }
    return undefined;
  };

  if (path.isAbsolute(name) || name.includes('/') || (WINDOWS && name.includes('\\'))) {
    const base = path.isAbsolute(name) ? name : path.resolve(cwd ?? process.cwd(), name);
    return withExtensions(base);
  }

  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const found = withExtensions(path.join(dir, name));
    if (found) return found;
  }
  return undefined;
}

/**
 * Run one process without a shell. Never retries. Preserves the real exit
 * code, kills on timeout, and bounds captured stdout/stderr so a runaway
 * child cannot exhaust memory. When stdout parses as a single JSON value it
 * is exposed as `receipt`; callers still own deciding what ok means.
 */
export async function runCommand(
  executable: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs;
  const signal = options.signal;
  if (signal?.aborted) {
    return {
      exitCode: -1,
      timedOut: false,
      aborted: true,
      stdout: '',
      stderr: 'aborted before spawn',
    };
  }

  return new Promise<CommandResult>((resolve) => {
    let child;
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        exitCode: -1,
        timedOut: false,
        stdout: '',
        stderr: `spawn failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }

    const stdout = new BoundedBuffer();
    const stderr = new BoundedBuffer();
    let spawnError: Error | undefined;
    let timedOut = false;
    let aborted = signal?.aborted === true;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeout: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      const out = stdout.text();
      const err = stderr.text();
      const result: CommandResult = {
        exitCode,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        stdout: out,
        stderr: spawnError ? `${err}${err ? '\n' : ''}spawn error: ${spawnError.message}` : err,
      };
      try {
        const parsed = JSON.parse(out);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          result.receipt = parsed as Record<string, unknown>;
        }
      } catch {
        /* stdout was not a single JSON object; raw text stays in stdout */
      }
      resolve(result);
    };

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      spawnError = error;
      finish(-1);
    });
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : -1);
    });

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      timeout = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* already gone */
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }, KILL_GRACE_MS);
      }, timeoutMs);
      timeout.unref?.();
    }

    if (signal) {
      onAbort = (): void => {
        if (settled) return;
        aborted = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* already gone */
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }, KILL_GRACE_MS);
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}
