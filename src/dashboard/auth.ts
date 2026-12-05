import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * `intec web` authentication: one password per machine, a signed session cookie, and
 * nothing secret in argv or in the URL. The password hash and the signing secret live
 * in `~/.config/intec/web.json` with mode 0600.
 */

export const SESSION_COOKIE = 'intec_web_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 8;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SECRET_BYTES = 32;

export interface PasswordHash {
  salt: string;
  hash: string;
}

export interface WebAuthConfig {
  version: 1;
  password: PasswordHash;
  /** HMAC key for session cookies; rotated whenever the password changes. */
  secret: string;
  updatedAt: string;
}

export interface SessionPayload {
  sub: 'intec-web';
  iat: number;
  exp: number;
}

/** A per-machine file, like the project registry, never inside the kit checkout. */
export function webConfigPath(home: string): string {
  return path.join(home, '.config', 'intec', 'web.json');
}

function parseConfig(text: string, file: string): WebAuthConfig {
  const raw = JSON.parse(text) as Partial<WebAuthConfig>;
  if (
    raw.version !== 1
    || !raw.password || typeof raw.password.salt !== 'string' || typeof raw.password.hash !== 'string'
    || typeof raw.secret !== 'string' || !raw.secret
  ) {
    throw new Error(`${file} is not a valid intec web config; re-run \`intec web passwd\``);
  }
  return {
    version: 1,
    password: { salt: raw.password.salt, hash: raw.password.hash },
    secret: raw.secret,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

/** Returns null when the password was never set, so the server can say so. */
export function loadAuth(home: string): WebAuthConfig | null {
  const file = webConfigPath(home);
  if (!fs.existsSync(file)) return null;
  return parseConfig(fs.readFileSync(file, 'utf-8'), file);
}

/** Temp file + rename with 0600 from the first byte, so a crash never leaves it readable. */
export function saveAuth(home: string, config: WebAuthConfig): string {
  const file = webConfigPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

export function hashPassword(password: string, salt = crypto.randomBytes(SALT_BYTES).toString('hex')): PasswordHash {
  const hash = crypto.scryptSync(password, Buffer.from(salt, 'hex'), KEY_BYTES, SCRYPT).toString('hex');
  return { salt, hash };
}

function sameBytes(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf-8');
  const right = Buffer.from(b, 'utf-8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function verifyPassword(config: WebAuthConfig, password: string): boolean {
  return sameBytes(hashPassword(password, config.password.salt).hash, config.password.hash);
}

/** The only supported length rule; anything else is a UI concern, not a security one. */
export function assertPassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`mật khẩu phải có ít nhất ${MIN_PASSWORD_LENGTH} ký tự`);
  }
}

/** Setting a password always mints a new secret, which revokes every existing session. */
export function setPassword(home: string, password: string): WebAuthConfig {
  assertPassword(password);
  const config: WebAuthConfig = {
    version: 1,
    password: hashPassword(password),
    secret: crypto.randomBytes(SECRET_BYTES).toString('base64url'),
    updatedAt: new Date().toISOString(),
  };
  saveAuth(home, config);
  return config;
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function sign(secret: string, data: string): string {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

/** HS256 by hand: no dependency, and the payload carries nothing worth encrypting. */
export function issueSession(secret: string, now = Date.now(), ttlMs = SESSION_TTL_MS): string {
  const issuedAt = Math.floor(now / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    sub: 'intec-web',
    iat: issuedAt,
    exp: issuedAt + Math.floor(ttlMs / 1000),
  } satisfies SessionPayload));
  const body = `${header}.${payload}`;
  return `${body}.${sign(secret, body)}`;
}

export function decodeSession(secret: string, token: string, now = Date.now()): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  if (!header || !payload || !signature) return null;
  if (!sameBytes(sign(secret, `${header}.${payload}`), signature)) return null;
  let decoded: SessionPayload;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as SessionPayload;
  } catch {
    return null;
  }
  if (decoded?.sub !== 'intec-web' || typeof decoded.exp !== 'number' || typeof decoded.iat !== 'number') return null;
  if (decoded.exp * 1000 <= now) return null;
  return decoded;
}

export function verifySession(secret: string, token: string, now = Date.now()): boolean {
  return decodeSession(secret, token, now) !== null;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    out[name] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

/** `Secure` is added only for an https origin: a loopback login over http must still work. */
export function sessionCookie(
  token: string,
  ttlMs = SESSION_TTL_MS,
  options: { secure?: boolean } = {},
): string {
  const maxAge = Math.floor(ttlMs / 1000);
  const secure = options.secure === true ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

export function expiredCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export interface LoginLimiter {
  /** True when this address may attempt another password. */
  allow(ip: string): boolean;
  fail(ip: string): void;
  succeed(ip: string): void;
  retryAfterSeconds(ip: string): number;
}

export interface LimiterOptions {
  /** Failed attempts allowed per window. */
  limit?: number;
  windowMs?: number;
  now?: () => number;
}

/** In-memory only: a restart clears it, which is fine for a single-user dashboard. */
export function createLoginLimiter(options: LimiterOptions = {}): LoginLimiter {
  const limit = options.limit ?? 5;
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? (() => Date.now());
  const attempts = new Map<string, { count: number; resetAt: number }>();

  const current = (ip: string): { count: number; resetAt: number } | null => {
    const entry = attempts.get(ip);
    if (!entry) return null;
    if (entry.resetAt <= now()) {
      attempts.delete(ip);
      return null;
    }
    return entry;
  };

  return {
    allow: (ip) => (current(ip)?.count ?? 0) < limit,
    fail: (ip) => {
      const entry = current(ip);
      if (entry) {
        entry.count += 1;
        return;
      }
      attempts.set(ip, { count: 1, resetAt: now() + windowMs });
    },
    succeed: (ip) => {
      attempts.delete(ip);
    },
    retryAfterSeconds: (ip) => {
      const entry = current(ip);
      if (!entry) return 0;
      return Math.max(1, Math.ceil((entry.resetAt - now()) / 1000));
    },
  };
}

/** Reads stdin to EOF, dropping the newline a pipe or heredoc leaves behind. */
export function readPasswordFromStdin(): string {
  const text = fs.readFileSync(0, 'utf-8');
  return text.replace(/\r?\n$/, '');
}

/** Reads without echo from a TTY; used by `intec web passwd`. */
export async function readPasswordFromTty(prompt: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('stdin không phải terminal; dùng --password-stdin (ví dụ: printf %s "$PW" | intec web passwd --password-stdin)');
  }
  stdout.write(prompt);
  const previousRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let value = '';
    const cleanup = (): void => {
      stdin.setRawMode(previousRaw ?? false);
      stdin.pause();
      stdin.off('data', onData);
      stdout.write('\n');
    };
    const onData = (chunk: Buffer | string): void => {
      const text = chunk.toString('utf-8');
      for (const char of text) {
        if (char === '\u0003') {
          cleanup();
          reject(new Error('đã huỷ'));
          return;
        }
        if (char === '\r' || char === '\n') {
          cleanup();
          resolve(value);
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (char === '\u0004') {
          cleanup();
          resolve(value);
          return;
        }
        value += char;
      }
    };
    stdin.on('data', onData);
  });
}

/** One call site for both prompts, so the confirmation always matches. */
export async function promptNewPassword(stdin: boolean): Promise<string> {
  let password: string;
  let confirm: string;
  if (stdin) {
    password = readPasswordFromStdin();
    confirm = password;
  } else {
    password = await readPasswordFromTty('Mật khẩu mới: ');
    confirm = await readPasswordFromTty('Nhập lại mật khẩu: ');
  }
  assertPassword(password);
  if (password !== confirm) throw new Error('hai lần nhập mật khẩu không khớp');
  return password;
}
