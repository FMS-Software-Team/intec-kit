import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';

/**
 * The pi agent writes one JSONL transcript per session under `~/.pi/agent/sessions/--<cwd>--/`,
 * with `/` in the working directory replaced by `-`. Orca cannot read those transcripts
 * (`agent_no_transcript`), so intec finds a worker's session straight from the file.
 * Everything here is read-only, bounded and tolerant of a half-written line.
 */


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


/** The first `maxBytes` of a file; a prompt is at the head, and the head is what identifies it. */
function readHead(file: string, maxBytes: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const read = fs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, read).toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Enough of a session file to hold its opening prompt, which is written before any tool call. */
export const PI_SESSION_HEAD_BYTES = 512 * 1024;

/** The text of one message body: a plain string, or the text parts of an array. */
function textOf(content: unknown): string {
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

/** Wrapping and echo change whitespace only; a comparison ignores that difference. */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The text of the first user entry of one session file, which for a worker is the prompt Orca typed
 * at launch. Only the head of the file is read: that entry is written before any tool call, and a
 * later entry of another session must never answer for this one.
 */
export function piSessionFirstUserText(file: string, maxBytes = PI_SESSION_HEAD_BYTES): string | null {
  let head: string;
  try {
    head = readHead(file, maxBytes);
  } catch {
    return null;
  }
  for (const line of head.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // The last line may be half written while pi appends; it is not the first user entry.
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (record.type !== 'message') continue;
    const message = record.message;
    if (!message || typeof message !== 'object') continue;
    const body = message as Record<string, unknown>;
    if (body.role !== 'user') continue;
    return textOf(body.content);
  }
  return null;
}

/**
 * The session file of a worker whose opening prompt carried `nonce`. Subagents and fixers share the
 * worktree and write their own files, so matching the first prompt is the only safe identification:
 * "newest file" could pick one of them.
 */
export function findPiSessionByFirstPrompt(
  home: string,
  worktreePath: string | null | undefined,
  nonce: string,
): string | null {
  const wanted = normalizeText(nonce);
  if (!wanted) return null;
  const dir = piSessionDir(home, worktreePath);
  if (!dir) return null;
  for (const file of piSessionFiles(dir)) {
    const first = piSessionFirstUserText(file);
    if (first && normalizeText(first).includes(wanted)) return file;
  }
  return null;
}
