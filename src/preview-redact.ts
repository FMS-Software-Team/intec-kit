import fs from 'node:fs';
import path from 'node:path';

export const PREVIEW_LOG_MAX_BYTES = 2 * 1024 * 1024;
const REDACTED = '[REDACTED]';

/**
 * Mandatory secret redaction patterns (GAP-11):
 * - Env var assignments ending in _SECRET, _TOKEN, _PASSWORD, _PASS, _KEY, _DSN, _URI
 * - HTTP Authorization headers (Bearer / Basic)
 * - Standalone Bearer tokens
 * - URL embedded credentials (https://user:pass@host)
 * - Database connection URIs (mongodb, mongodb+srv, postgres, postgresql, redis, mysql)
 */
const ENV_SECRET_RE = /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASS|KEY|DSN|URI)[A-Z0-9_]*)\s*=\s*('[^']*'|"[^"]*"|[^\s'"]+)/g;
const AUTH_HEADER_RE = /(Authorization\s*:\s*(?:Bearer|Basic)\s+)\S+/gi;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g;
const URL_CREDENTIALS_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const DB_URI_RE = /((?:mongodb(?:\+srv)?|postgres(?:ql)?|redis|mysql):\/\/)[^\s'"]+/gi;

export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let out = text
    .replace(DB_URI_RE, `$1${REDACTED}`)
    .replace(URL_CREDENTIALS_RE, `$1${REDACTED}:${REDACTED}@`)
    .replace(AUTH_HEADER_RE, `$1${REDACTED}`)
    .replace(BEARER_TOKEN_RE, `$1${REDACTED}`)
    .replace(ENV_SECRET_RE, `$1=${REDACTED}`);
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join(REDACTED);
    }
  }
  return out;
}

export function previewLogsDir(home: string): string {
  return path.join(home, '.config', 'intec', 'preview-logs');
}

export function previewLogPath(home: string, todoId: number, round: number): string {
  return path.join(previewLogsDir(home), `${todoId}-r${round}.log`);
}

/** Writes or appends build/run log outside worktree with 0600 permissions. */
export function writePreviewLog(
  home: string,
  todoId: number,
  round: number,
  content: string,
  opts: { append?: boolean; redact?: boolean; extraSecrets?: readonly string[] } = {},
): string {
  const file = previewLogPath(home, todoId, round);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = opts.redact ? redactSecrets(content, opts.extraSecrets) : content;
  const flag = opts.append ? 'a' : 'w';
  const fd = fs.openSync(file, flag, 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf-8');
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(file, 0o600);
  return file;
}

export interface TailLogResult {
  log: string;
  truncated: boolean;
  totalBytes: number;
}

/**
 * Reads the tail of a log file (capped at maxBytes, default 2 MB) and redacts all secrets.
 * Never returns unredacted secrets.
 */
export function readTailLog(
  file: string,
  maxBytes: number = PREVIEW_LOG_MAX_BYTES,
  extraSecrets: readonly string[] = [],
): TailLogResult {
  if (!fs.existsSync(file)) {
    return { log: '', truncated: false, totalBytes: 0 };
  }
  const stat = fs.statSync(file);
  const totalBytes = stat.size;
  if (totalBytes === 0) {
    return { log: '', truncated: false, totalBytes: 0 };
  }
  const truncated = totalBytes > maxBytes;
  const readBytes = truncated ? maxBytes : totalBytes;
  const offset = truncated ? totalBytes - maxBytes : 0;
  const buf = Buffer.alloc(readBytes);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, readBytes, offset);
  } finally {
    fs.closeSync(fd);
  }
  let raw = buf.toString('utf-8');
  if (truncated) {
    const firstNewline = raw.indexOf('\n');
    if (firstNewline >= 0 && firstNewline < 512) {
      raw = raw.slice(firstNewline + 1);
    }
  }
  return {
    log: redactSecrets(raw, extraSecrets),
    truncated,
    totalBytes,
  };
}

/** Reads the last N lines of a log file with secret redaction (e.g. 100 lines for notify). */
export function readTailLogLines(
  file: string,
  maxLines = 100,
  extraSecrets: readonly string[] = [],
): string[] {
  const { log } = readTailLog(file, PREVIEW_LOG_MAX_BYTES, extraSecrets);
  if (!log) return [];
  const lines = log.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-maxLines);
}

/** Deletes preview logs for a todo (either a single round or all rounds for that todo). */
export function deletePreviewLogs(home: string, todoId: number, round?: number): number {
  const dir = previewLogsDir(home);
  if (!fs.existsSync(dir)) return 0;
  if (round !== undefined) {
    const target = previewLogPath(home, todoId, round);
    if (!fs.existsSync(target)) return 0;
    fs.rmSync(target, { force: true });
    return 1;
  }
  const prefix = `${todoId}-r`;
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(prefix) && name.endsWith('.log')) {
      fs.rmSync(path.join(dir, name), { force: true });
      removed++;
    }
  }
  return removed;
}
