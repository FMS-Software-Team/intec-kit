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

/** The roles pi writes while a turn runs; only these entries count as activity. */
const PROGRESS_ROLES: readonly string[] = ['assistant', 'user', 'toolResult'];

/** One `message` entry of a pi session file, as a review needs to see it. */
export interface PiSessionMessage {
  /** Position among the parsed message entries, oldest first. */
  index: number;
  role: string;
  /** Text parts joined; '' for a tool result or a thinking-only turn. */
  text: string;
  stopReason: string | null;
  /**
   * Why pi ended the turn abnormally, as the provider wrote it: `502 {"retryable":true,...}`,
   * `read ECONNRESET`, `AggregateError (ETIMEDOUT)`. Null when the turn ended normally.
   */
  errorMessage: string | null;
  /** Entry id pi wrote, when the line carries one; part of the progress fingerprint. */
  id: string | null;
  /** Entry timestamp (or the message body's), normalised to a string; also part of the fingerprint. */
  timestamp: string | null;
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

/** A timestamp pi may write as an ISO string or as epoch milliseconds; both become a string. */
function timestampOf(value: unknown): string | null {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * The provider error of a turn. pi writes a string; an object is flattened instead of dropped, so a
 * shaped payload still explains itself. Anything else reads as "no error recorded".
 */
function errorTextOf(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!value || typeof value !== 'object') return null;
  const shaped = value as Record<string, unknown>;
  const text = typeof shaped.message === 'string' ? shaped.message : '';
  const code = typeof shaped.code === 'string' ? shaped.code : '';
  const status = typeof shaped.status === 'number' ? String(shaped.status) : '';
  const joined = [status, code, text].filter(Boolean).join(' ').trim();
  if (joined) return joined;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/**
 * Every parseable `message` entry of the tail, oldest first. A broken or torn line (a file being
 * written, or the truncated first line of the tail) is skipped instead of throwing; a line of any
 * other type (`session`, `model_change`, `custom_message`, …) carries no turn and is skipped too.
 */
export function piSessionMessages(file: string, options: PiSessionOptions = {}): PiSessionMessage[] {
  const tail = piSessionTail(file, options);
  if (!tail) return [];
  const lines = tail.split('\n').slice(-(options.maxLines ?? PI_SESSION_TAIL_LINES));
  const messages: PiSessionMessage[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (record.type !== 'message') continue;
    const message = record.message;
    if (!message || typeof message !== 'object') continue;
    const body = message as Record<string, unknown>;
    const role = typeof body.role === 'string' ? body.role : '';
    messages.push({
      index: messages.length,
      role,
      text: textOf(body.content),
      stopReason: typeof body.stopReason === 'string' ? body.stopReason : null,
      errorMessage: errorTextOf(body.errorMessage),
      id: typeof record.id === 'string' && record.id ? record.id : null,
      timestamp: timestampOf(record.timestamp) ?? timestampOf(body.timestamp),
    });
  }
  return messages;
}

/** What one poll of a session file can say about the turn that is running in it. */
export interface PiSessionSnapshot {
  /** Every parseable `message` entry of the tail, oldest first. */
  messages: PiSessionMessage[];
  /** The assistant turns of the whole tail, in order; this is what a review reads as mail. */
  text: string;
  /** Every message entry, whatever it contains. */
  messageCount: number;
  /** Entries that prove real work: a tool result, a turn with text, or a turn that called a tool. */
  activityCount: number;
  /**
   * Fingerprint of the newest entry that proves real work; stable when a `custom_message` or a
   * thinking-only turn is appended, so a growing file is never mistaken for progress. Null when
   * the tail holds no activity at all.
   */
  lastActivityKey: string | null;
}

/**
 * A message entry is activity when it carries text, when it is a tool result, or when it is an
 * assistant turn that stopped for a tool call. An assistant entry with only thinking parts and no
 * tool call is a draft, not progress.
 */
function isActivity(message: PiSessionMessage): boolean {
  if (!PROGRESS_ROLES.includes(message.role)) return false;
  if (message.role !== 'assistant') return true;
  return Boolean(message.text) || message.stopReason === 'toolUse';
}

/** One read of the tail: the assistant text plus the entries that prove activity. */
export function piSessionSnapshot(file: string, options: PiSessionOptions = {}): PiSessionSnapshot {
  const messages = piSessionMessages(file, options);
  const texts = messages
    .filter((message) => message.role === 'assistant' && message.text)
    .map((message) => message.text);
  const activityCount = messages.filter(isActivity).length;
  return {
    messages,
    text: texts.join('\n'),
    messageCount: messages.length,
    activityCount,
    lastActivityKey: activityKey(lastActivity(messages), activityCount),
  };
}

/** The newest entry that proves work; the tail is short, so a backwards walk is enough. */
function lastActivity(messages: readonly PiSessionMessage[]): PiSessionMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isActivity(messages[i])) return messages[i];
  }
  return null;
}

/**
 * A fingerprint of one activity entry. `id`/`timestamp` identify the entry itself, so appending
 * lines that are not activity (a `custom_message`, a thinking-only turn) cannot change the key.
 * A fixture without either falls back to the activity count plus the entry's own shape and tail,
 * which still moves when a genuinely new turn appears and holds still when only noise is added.
 */
function activityKey(message: PiSessionMessage | null, activityCount: number): string | null {
  if (!message) return null;
  const stop = message.stopReason ?? '';
  if (message.id || message.timestamp) {
    return [message.id ?? '', message.timestamp ?? '', message.role, stop, String(message.text.length)].join('\u0000');
  }
  return [String(activityCount), message.role, stop, String(message.text.length), message.text.slice(-120)].join('\u0000');
}

/**
 * The assistant turns of one session file, oldest first. A broken or torn line (a file being
 * written, or the truncated first line of the tail) is skipped instead of throwing.
 */
export function piAssistantText(file: string, options: PiSessionOptions = {}): string {
  return piSessionSnapshot(file, options).text;
}

/** Whether one session file carries `needle` as something intec typed into that terminal. Only user
 * entries count: an assistant turn or a tool result that merely quotes the same text (a worker
 * reading `src/todos.ts`, for example) must never identify a file as the other party's session.
 */
export function piSessionHasText(file: string, needle: string, options: PiSessionOptions = {}): boolean {
  const wanted = normalizeText(needle);
  if (!wanted) return false;
  return piSessionMessages(file, options)
    .some((message) => message.role === 'user' && normalizeText(message.text).includes(wanted));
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
 * The session file of a worker whose opening prompt carried `nonce`. Reviewers and fixers share the
 * worktree and write their own files, so matching the first prompt is the only safe identification:
 * "newest file" would pick a reviewer.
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

/** What one poll can say about the turn that followed a prompt intec typed. */
export interface PiTurnState {
  /** Role of the last message entry after the prompt. */
  role: string;
  /** `stopReason` of that entry when it is an assistant turn; null otherwise. */
  stopReason: string | null;
  /** Provider error of that entry, when pi ended the turn abnormally. */
  errorMessage: string | null;
  /** Assistant text written after the prompt, joined. */
  text: string;
}

/**
 * The turn that follows the newest user entry carrying `anchor` (the marker intec typed for this
 * round). Anchoring matters: without it, the `stopReason: "stop"` of an earlier turn would be read
 * as this round's ending. Null when the prompt is not in the tail yet.
 */
export function piTurnAfter(messages: PiSessionMessage[], anchor: string): PiTurnState | null {
  const wanted = normalizeText(anchor);
  if (!wanted) return null;
  let at = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user' && normalizeText(message.text).includes(wanted)) {
      at = i;
      break;
    }
  }
  if (at < 0 || at === messages.length - 1) return null;
  const after = messages.slice(at + 1);
  const last = after[after.length - 1];
  return {
    role: last.role,
    stopReason: last.role === 'assistant' ? last.stopReason : null,
    errorMessage: last.role === 'assistant' ? last.errorMessage : null,
    text: after
      .filter((message) => message.role === 'assistant' && message.text)
      .map((message) => message.text)
      .join('\n'),
  };
}

export interface PiSessionRead extends PiSessionSnapshot {
  /** Absolute path of the session file the text came from. */
  file: string;
}

/** What one provider error line says about retrying it, parsed defensively. */
export interface UpstreamFailure {
  /** The provider (or the status/socket text) says the same request may work again. */
  retryable: boolean;
  /** Provider-requested delay in seconds, when the line carries a usable one. */
  retryAfterSeconds: number | null;
  /** HTTP status named by the line, when there is one. */
  status: number | null;
}

/**
 * Failures a short wait can plausibly fix: a reset/timed-out socket, an overloaded provider, a rate
 * limit. Anything else (a missing file, a rejected prompt) stays a real failure.
 */
const RETRYABLE_UPSTREAM = /ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|socket hang up|rate limit|\b(?:429|500|502|503|504)\b/i;

/** The JSON payload carried after the status code, or null when the line is not JSON. */
function errorPayload(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** `retry_after` may be a number or a numeric string; anything else is not a hint. */
function retryAfterOf(value: unknown): number | null {
  const seconds = typeof value === 'string' ? Number(value.trim()) : value;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** A leading `502`, `HTTP 504` or a bare 5xx/429 token in the line. */
function statusOf(text: string): number | null {
  const match = /(?:^|\s)([45]\d{2})\b/.exec(text);
  return match ? Number(match[1]) : null;
}

/**
 * Reads one provider error line (`502 {"retryable":true,"retry_after":60}`, `read ECONNRESET`,
 * `AggregateError (ETIMEDOUT)`). A line that is not JSON is still classified by its text, and a
 * malformed payload never throws: a review must stay able to report the failure it saw.
 */
export function upstreamFailure(errorMessage: string | null | undefined): UpstreamFailure | null {
  const text = typeof errorMessage === 'string' ? errorMessage.trim() : '';
  if (!text) return null;
  const payload = errorPayload(text);
  const status = typeof payload?.status === 'number' ? payload.status : statusOf(text);
  return {
    retryable: payload?.retryable === true || RETRYABLE_UPSTREAM.test(text),
    retryAfterSeconds: retryAfterOf(payload?.retry_after),
    status,
  };
}

/** How one party's session file is recognised among the sessions of the same worktree. */
export interface PiSessionSource {
  /** File already chosen for this party; kept while it exists and still matches. */
  sticky?: string | null;
  /** Text intec typed into that party's terminal, which only that party's session carries. */
  needle?: string | null;
  /** Every needle typed for this party so far, so the sticky file survives a round change. */
  needles?: string[] | null;
  /** Session files already resolved as the other party, which this search must never return. */
  excludeFiles?: string[] | null;
}

/** Anything beyond this many sessions in one worktree is not worth scanning on every poll. */
const MAX_CANDIDATES = 8;

/**
 * The session file of one party. The sticky file wins while it exists and still carries a needle
 * typed for this party; a needle tells two sessions of the same worktree apart, so a worker's
 * session is never read as the reviewer's reply. `excludeFiles` is applied symmetrically before
 * every step, fallback included. Null when no file is identified yet: pi may still be starting, and
 * guessing would latch onto the other party's file.
 */
export function findPiSessionFile(
  home: string,
  worktreePath: string | null | undefined,
  source: PiSessionSource = {},
): string | null {
  const excluded = new Set((source.excludeFiles ?? []).filter((file): file is string => Boolean(file)));
  const needles = [...new Set([
    ...(source.needles ?? []),
    ...(source.needle ? [source.needle] : []),
  ].filter((needle): needle is string => Boolean(needle)))].map(normalizeText).filter(Boolean);
  const matches = (file: string): boolean => needles.some((needle) => piSessionHasText(file, needle));
  const sticky = source.sticky ?? null;
  if (sticky && !excluded.has(sticky) && isFile(sticky) && (needles.length === 0 || matches(sticky))) return sticky;
  const dir = piSessionDir(home, worktreePath);
  if (!dir) return null;
  const candidates = piSessionFiles(dir).filter((file) => !excluded.has(file)).slice(0, MAX_CANDIDATES);
  if (needles.length === 0) {
    // Two sessions of one worktree cannot be told apart without a needle, so none is guessed.
    return candidates.length === 1 ? candidates[0] : null;
  }
  return candidates.find(matches) ?? null;
}

/** The session file a review reads; kept for callers that only have a sticky path. */
export function piSessionFile(
  home: string,
  worktreePath: string | null | undefined,
  sticky: string | null = null,
): string | null {
  return findPiSessionFile(home, worktreePath, { sticky });
}

/** One party's session, or null when pi never wrote a file this party can be identified in. */
export function readPiSessionMail(
  home: string,
  worktreePath: string | null | undefined,
  source: PiSessionSource = {},
  options: PiSessionOptions = {},
): PiSessionRead | null {
  const file = findPiSessionFile(home, worktreePath, source);
  if (!file) return null;
  return { file, ...piSessionSnapshot(file, options) };
}
