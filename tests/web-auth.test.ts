import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MIN_PASSWORD_LENGTH, SESSION_COOKIE, SESSION_TTL_MS, assertPassword, createLoginLimiter,
  decodeSession, expiredCookie, hashPassword, issueSession, loadAuth, parseCookies, saveAuth,
  sessionCookie, setPassword, verifyPassword, verifySession, webConfigPath,
  type WebAuthConfig,
} from '../src/dashboard/auth.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-auth-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('password storage', () => {
  it('hashes with a per-password salt and never stores the plain text', () => {
    const first = hashPassword('correct horse');
    const second = hashPassword('correct horse');
    expect(first.salt).not.toBe(second.salt);
    expect(first.hash).not.toBe(second.hash);
    expect(first.hash).not.toContain('correct horse');
    const config: WebAuthConfig = { version: 1, password: first, secret: 's', updatedAt: 'now' };
    expect(verifyPassword(config, 'correct horse')).toBe(true);
    expect(verifyPassword(config, 'wrong horse')).toBe(false);
    expect(verifyPassword(config, '')).toBe(false);
  });

  it('refuses a password shorter than the minimum', () => {
    expect(() => assertPassword('short')).toThrow(new RegExp(String(MIN_PASSWORD_LENGTH)));
    expect(() => assertPassword('x'.repeat(MIN_PASSWORD_LENGTH))).not.toThrow();
  });

  it('writes ~/.config/intec/web.json readable only by the user', () => {
    const config = setPassword(home, 'a-long-enough-password');
    const file = webConfigPath(home);
    expect(file).toBe(path.join(home, '.config', 'intec', 'web.json'));
    const stat = fs.statSync(file);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(loadAuth(home)).toMatchObject({ version: 1, secret: config.secret });
    expect(fs.readFileSync(file, 'utf-8')).not.toContain('a-long-enough-password');
  });

  it('returns null before a password is set and rejects a corrupt file', () => {
    expect(loadAuth(home)).toBeNull();
    fs.mkdirSync(path.dirname(webConfigPath(home)), { recursive: true });
    fs.writeFileSync(webConfigPath(home), '{"version":1}');
    expect(() => loadAuth(home)).toThrow(/not a valid intec web config/);
  });

  it('rotates the session secret whenever the password changes', () => {
    const first = setPassword(home, 'first-long-password');
    const session = issueSession(first.secret);
    const second = setPassword(home, 'second-long-password');
    expect(second.secret).not.toBe(first.secret);
    expect(verifySession(second.secret, session)).toBe(false);
    expect(verifyPassword(second, 'second-long-password')).toBe(true);
  });

  it('saves a config atomically and keeps 0600 on rewrite', () => {
    const config = setPassword(home, 'a-long-enough-password');
    saveAuth(home, config);
    saveAuth(home, { ...config, secret: 'rotated' });
    expect(fs.statSync(webConfigPath(home)).mode & 0o777).toBe(0o600);
    expect(loadAuth(home)?.secret).toBe('rotated');
  });
});

describe('session tokens', () => {
  it('signs and verifies a payload with its expiry', () => {
    const now = 1_700_000_000_000;
    const token = issueSession('secret', now);
    expect(token.split('.')).toHaveLength(3);
    expect(decodeSession('secret', token, now + 1000)).toMatchObject({ sub: 'intec-web' });
    expect(verifySession('secret', token, now + SESSION_TTL_MS - 1000)).toBe(true);
    expect(verifySession('secret', token, now + SESSION_TTL_MS + 1000)).toBe(false);
  });

  it('rejects a token signed with another secret or edited in transit', () => {
    const now = Date.now();
    const token = issueSession('secret', now);
    expect(verifySession('other-secret', token, now)).toBe(false);
    const [header, payload, signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'intec-web', iat: 0, exp: 99_999_999_999 })).toString('base64url');
    expect(verifySession('secret', `${header}.${forged}.${signature}`, now)).toBe(false);
    expect(verifySession('secret', `${header}.${payload}.${signature}x`, now)).toBe(false);
    expect(verifySession('secret', 'not-a-token', now)).toBe(false);
  });

  it('sets HttpOnly, SameSite=Strict and a seven-day lifetime on the cookie', () => {
    const cookie = sessionCookie(issueSession('secret'));
    expect(cookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain(`Max-Age=${SESSION_TTL_MS / 1000}`);
    expect(expiredCookie()).toContain('Max-Age=0');
  });

  it('rejects a session whose signature length differs without throwing', () => {
    const token = issueSession('secret');
    const [header, payload] = token.split('.');
    expect(verifySession('secret', `${header}.${payload}`)).toBe(false);
    expect(verifySession('secret', `${header}.${payload}.`)).toBe(false);
    expect(verifySession('', token)).toBe(false);
  });

  it('parses a Cookie header with several cookies', () => {
    expect(parseCookies(`${SESSION_COOKIE}=abc.def; theme=dark`)).toEqual({ [SESSION_COOKIE]: 'abc.def', theme: 'dark' });
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies('broken')).toEqual({});
  });
});

describe('login rate limiter', () => {
  it('allows five failures per window and then blocks', () => {
    let now = 1_000;
    const limiter = createLoginLimiter({ limit: 5, windowMs: 60_000, now: () => now });
    for (let i = 0; i < 5; i++) {
      expect(limiter.allow('127.0.0.1')).toBe(true);
      limiter.fail('127.0.0.1');
    }
    expect(limiter.allow('127.0.0.1')).toBe(false);
    expect(limiter.retryAfterSeconds('127.0.0.1')).toBe(60);
    expect(limiter.allow('10.0.0.2')).toBe(true);
    now += 60_000;
    expect(limiter.allow('127.0.0.1')).toBe(true);
  });

  it('clears the counter after a successful login', () => {
    const limiter = createLoginLimiter({ limit: 2, windowMs: 60_000 });
    limiter.fail('127.0.0.1');
    limiter.succeed('127.0.0.1');
    expect(limiter.retryAfterSeconds('127.0.0.1')).toBe(0);
    expect(limiter.allow('127.0.0.1')).toBe(true);
  });
});

describe('secure cookie flag', () => {
  it('adds ; Secure only when the login happened over https', () => {
    const token = issueSession('secret');
    const plain = sessionCookie(token);
    expect(plain).not.toContain('Secure');

    const secure = sessionCookie(token, SESSION_TTL_MS, { secure: true });
    expect(secure).toContain('; Secure');
    expect(secure).toContain('HttpOnly');
    expect(secure).toContain('SameSite=Strict');
    expect(secure).toContain(`Max-Age=${SESSION_TTL_MS / 1000}`);
    expect(secure.startsWith(`${SESSION_COOKIE}=${token};`)).toBe(true);

    expect(sessionCookie(token, SESSION_TTL_MS, { secure: false })).not.toContain('Secure');
  });
});
