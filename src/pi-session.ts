import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';

/**
 * The pi agent writes one JSONL transcript per session under `~/.pi/agent/sessions/--<cwd>--/`,
 * with `/` in the working directory replaced by `-`. Orca cannot read those transcripts
 * (`agent_no_transcript`), so a todo review reads the assistant turns straight from the file.
 * Everything here is read-only, bounded and tolerant of a half-written line.
 */

/** Only the tail of a session file is read: a review answer is always near its end. */
export const PI_SESSION_TAIL_BYTES = 2 * 1024 * 1024;
export const PI_SESSION_TAIL_LINES = 500;

/** Meaningful temp dirs are never this deep; the bound keeps the path join honest. */
const MAX_PATH_LENGTH = 4096;

export function piSessionsRoot(home: string): string {
  return path.join(home, '.pi', 'agent', 'sessions');
}

/**
 * `/home/u/w/x` → `--home-u-w-x--`, the directory pi uses for that working directory.
 * A trailing slash is dropped first, exactly as pi does for the same path.
 */
export function piSessionDirName(worktreePath: string): string {
  const trimmed = worktreePath.trim().replace(/\/+$/, '');
  const absolute = path.resolve(trimmed || '/').slice(0, MAX_PATH_LENGTH);
  // The leading slash becomes the first of the two dashes pi wraps the name in.
  return `--${absolute.replace(/^\//, '').replace(/\//g, '-')}--`;
}

/** The worktree's own session directory, or null when pi never ran there. */
export function piSessionDir(home: string, worktreePath: string | null | undefined): string | null {
  if (typeof worktreePath !== 'string' || !worktreePath.trim()) return null;
  const dir = path.join(piSessionsRoot(home), piSessionDirName(worktreePath));
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The newest `*.jsonl` of one session directory. Only that directory is listed, so a sibling
 * worktree's transcript can never answer for this one.
 */
export function newestPiSessionFile(dir: string): string | null {
  return piSessionFiles(dir)[0] ?? null;
}

/** Every session file of one directory, newest first; a vanished file is skipped. */
export function piSessionFiles(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const files: { file: string; mtime: number }[] = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) files.push({ file, mtime: stat.mtimeMs });
    } catch {
      // The file vanished between readdir and stat; try the next one.
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime).map((entry) => entry.file);
}

/** The last `maxBytes` of a file, decoded as UTF-8; a partial first line is the caller's problem. */
function readTail(file: string, maxBytes: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buffer, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    return buffer.subarray(0, read).toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

/** The text of an assistant message entry, or '' for any other JSONL line. */
function assistantTextOf(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return '';
  const record = entry as Record<string, unknown>;
  if (record.type !== 'message') return '';
  const message = record.message;
  if (!message || typeof message !== 'object') return '';
  const body = message as Record<string, unknown>;
  if (body.role !== 'assistant') return '';
  const content = body.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const piece = part as Record<string, unknown>;
    // Thinking parts are drafts, never the reply: only text parts carry the mail block.
    if (piece.type !== 'text' || typeof piece.text !== 'string' || !piece.text) continue;
    parts.push(piece.text);
  }
  return parts.join('\n');
}

export interface PiSessionOptions {
  maxBytes?: number;
  maxLines?: number;
}

/** The raw tail of a session file: every role, as pi wrote it. */
export function piSessionTail(file: string, options: PiSessionOptions = {}): string {
  try {
    return readTail(file, options.maxBytes ?? PI_SESSION_TAIL_BYTES);
  } catch {
    // The file vanished between listing and reading; the caller falls back to the next channel.
    return '';
  }
}

/** Whether the tail of a session file mentions `needle`, which is how one party's file is found. */
export function piSessionHasText(file: string, needle: string, options: PiSessionOptions = {}): boolean {
  if (!needle) return false;
  return piSessionTail(file, options).includes(needle);
}

/**
 * The assistant turns of one session file, oldest first. A broken or torn line (a file being
 * written, or the truncated first line of the tail) is skipped instead of throwing.
 */
export function piAssistantText(file: string, options: PiSessionOptions = {}): string {
  const tail = piSessionTail(file, options);
  if (!tail) return '';
  const lines = tail.split('\n').slice(-(options.maxLines ?? PI_SESSION_TAIL_LINES));
  const texts: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const text = assistantTextOf(entry);
    if (text) texts.push(text);
  }
  return texts.join('\n');
}

export interface PiSessionRead {
  /** Absolute path of the session file the text came from. */
  file: string;
  text: string;
}

/** How one party's session file is recognised among the sessions of the same worktree. */
export interface PiSessionSource {
  /** File already chosen for this party; kept while it exists and still matches. */
  sticky?: string | null;
  /** Text intec typed into that party's terminal, which only that party's session carries. */
  needle?: string | null;
}

/** Anything beyond this many sessions in one worktree is not worth scanning on every poll. */
const MAX_CANDIDATES = 8;

/**
 * The session file of one party. The sticky file wins while it exists; a needle (the text typed
 * into that terminal) tells two sessions of the same worktree apart, so a worker's session is never
 * read as the reviewer's reply. Null when no file carries the needle yet: pi may still be starting.
 */
export function findPiSessionFile(
  home: string,
  worktreePath: string | null | undefined,
  source: PiSessionSource = {},
): string | null {
  const sticky = source.sticky ?? null;
  const needle = source.needle ?? null;
  if (sticky && isFile(sticky) && (!needle || piSessionHasText(sticky, needle))) return sticky;
  const dir = piSessionDir(home, worktreePath);
  if (!dir) return null;
  const candidates = piSessionFiles(dir).slice(0, MAX_CANDIDATES);
  if (!needle) return candidates[0] ?? null;
  const match = candidates.find((file) => piSessionHasText(file, needle));
  if (match) return match;
  // A worktree with a single session cannot be confused with another party, so it still answers
  // when pi stored the typed text differently from what intec sent.
  return candidates.length === 1 ? candidates[0] : null;
}

/** The session file a review reads; kept for callers that only have a sticky path. */
export function piSessionFile(
  home: string,
  worktreePath: string | null | undefined,
  sticky: string | null = null,
): string | null {
  return findPiSessionFile(home, worktreePath, { sticky });
}

/** Assistant text of one party's session, or null when pi never wrote it there. */
export function readPiSessionMail(
  home: string,
  worktreePath: string | null | undefined,
  source: PiSessionSource = {},
  options: PiSessionOptions = {},
): PiSessionRead | null {
  const file = findPiSessionFile(home, worktreePath, source);
  if (!file) return null;
  return { file, text: piAssistantText(file, options) };
}
