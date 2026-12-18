import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  PreviewConfigError,
  assertNoLegacyProviderKey,
  basicAuthCredentialsPath,
  buildPreviewHostname,
  buildPreviewUrl,
  computeEnvFingerprint,
  ensureBasicAuthCredentials,
  isBasicAuthRotationDue,
  loadBasicAuthCredentials,
  loadTestAccount,
  parseEnvFileContent,
  parsePreviewConfig,
  rotateBasicAuthCredentials,
  validateEnvFilePermissions,
  validateMongoReadOnlyConfig,
} from '../src/preview-config.js';
import {
  PREVIEW_LOG_MAX_BYTES,
  deletePreviewLogs,
  previewLogPath,
  readTailLog,
  readTailLogLines,
  redactSecrets,
  writePreviewLog,
} from '../src/preview-redact.js';
import { loadRegistry, registryPath, saveRegistry } from '../src/projects.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-preview-cfg-'));
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function basePreviewRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    previewBaseDomain: '192.168.1.10.sslip.io',
    proxyPort: 9543,
    backendNetwork: 'demo_application_default',
    testBackend: 'demo-be',
    ...overrides,
  };
}

describe('preview-config (AC-07, AC-11, AC-14, AC-17, AC-49)', () => {
  it('AC-07: validates 0600 env-file permissions and rejects permissive modes like 0644', () => {
    const envFile = path.join(home, '.config', 'intec', 'stacks', 'demo-web.env');
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, 'PORT=3000\nNEXT_PUBLIC_APP=demo\n', { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);

    expect(() => validateEnvFilePermissions(envFile)).not.toThrow();

    fs.chmodSync(envFile, 0o644);
    expect(() => validateEnvFilePermissions(envFile)).toThrow(PreviewConfigError);
    expect(() => validateEnvFilePermissions(envFile)).toThrow(/0600/);

    fs.chmodSync(envFile, 0o640);
    expect(() => validateEnvFilePermissions(envFile)).toThrow(PreviewConfigError);

    expect(() => validateEnvFilePermissions(path.join(home, 'missing.env'))).toThrow(PreviewConfigError);
  });

  it('AC-07: computeEnvFingerprint is deterministic regardless of key order and sensitive to changes', () => {
    const fpA = computeEnvFingerprint({ B: '2', A: '1', MONGO_RO_URI: 'mongodb://ro:pw@host/db' });
    const fpB = computeEnvFingerprint({ MONGO_RO_URI: 'mongodb://ro:pw@host/db', A: '1', B: '2' });
    const fpChanged = computeEnvFingerprint({ A: '1', B: '3', MONGO_RO_URI: 'mongodb://ro:pw@host/db' });

    expect(fpA).toBe(fpB);
    expect(fpA).toHaveLength(16);
    expect(fpChanged).not.toBe(fpA);
  });

  it('AC-07: buildArgsPublic allows NEXT_PUBLIC_* / VITE_PUBLIC_* and rejects secret build-args', () => {
    const ok = parsePreviewConfig(
      basePreviewRaw({ buildArgsPublic: ['NEXT_PUBLIC_API_URL', 'VITE_PUBLIC_TITLE'] }),
      'sessions[0].preview',
    );
    expect(ok.buildArgsPublic).toEqual(['NEXT_PUBLIC_API_URL', 'VITE_PUBLIC_TITLE']);

    for (const secretArg of ['DATABASE_URL', 'JWT_SECRET', 'API_KEY', 'MONGO_RO_URI', 'AWS_ACCESS_KEY_ID']) {
      expect(() =>
        parsePreviewConfig(basePreviewRaw({ buildArgsPublic: [secretArg] }), 'sessions[0].preview'),
      ).toThrow(PreviewConfigError);
    }
  });

  it('AC-07: loadTestAccount enforces 0600 and parses JSON or env formats', () => {
    const jsonAcct = path.join(home, 'qa.json');
    fs.writeFileSync(jsonAcct, JSON.stringify({ username: 'qa-bot', password: 'pw-123' }), { mode: 0o600 });
    fs.chmodSync(jsonAcct, 0o600);
    expect(loadTestAccount(jsonAcct)).toEqual({ account: { username: 'qa-bot', password: 'pw-123' }, error: null });

    fs.chmodSync(jsonAcct, 0o644);
    const bad = loadTestAccount(jsonAcct);
    expect(bad.account).toBeNull();
    expect(bad.error).toMatch(/0600/);

    const envAcct = path.join(home, 'qa.env');
    fs.writeFileSync(envAcct, 'export QA_USERNAME="qa-env"\nQA_PASSWORD=\'secret-pw\'\n', { mode: 0o600 });
    fs.chmodSync(envAcct, 0o600);
    expect(loadTestAccount(envAcct)).toEqual({ account: { username: 'qa-env', password: 'secret-pw' }, error: null });
    expect(parseEnvFileContent('FOO="bar"\n# comment\nBAZ=\'qux\'')).toEqual({ FOO: 'bar', BAZ: 'qux' });
  });

  it('AC-11(a): rejects Mongo config missing readOnlyUriEnv, requiredReadOnly: false, or write/admin users', () => {
    expect(() =>
      parsePreviewConfig(
        basePreviewRaw({ sharedDb: { mongo: { requiredReadOnly: true } } }),
        'sessions[0].preview',
      ),
    ).toThrow(PreviewConfigError);

    expect(() =>
      parsePreviewConfig(
        basePreviewRaw({ sharedDb: { mongo: { requiredReadOnly: false, readOnlyUriEnv: 'MONGO_RO_URI' } } }),
        'sessions[0].preview',
      ),
    ).toThrow(PreviewConfigError);

    // Env contains MONGO var without sharedDb.mongo declaration
    expect(() =>
      validateMongoReadOnlyConfig({ sharedDb: undefined }, { MONGO_URI: 'mongodb://ro:pw@mongo:27017/demo' }),
    ).toThrow(PreviewConfigError);

    const cfg = parsePreviewConfig(
      basePreviewRaw({ sharedDb: { mongo: { requiredReadOnly: true, readOnlyUriEnv: 'MONGO_RO_URI' } } }),
      'sessions[0].preview',
    );

    // Admin / write users rejected
    for (const user of ['admin', 'root', 'superuser', 'mongoadmin', 'readwrite', 'tms_writer', 'app_admin']) {
      expect(() =>
        validateMongoReadOnlyConfig(cfg, { MONGO_RO_URI: `mongodb+srv://${user}:pw@cluster.example/demo` }),
      ).toThrow(PreviewConfigError);
    }

    // Extra writable Mongo URI alongside readOnlyUriEnv rejected
    expect(() =>
      validateMongoReadOnlyConfig(cfg, {
        MONGO_RO_URI: 'mongodb://demo_ro:pw@mongo:27017/demo',
        MONGO_URI: 'mongodb://demo_rw:pw@mongo:27017/demo',
      }),
    ).toThrow(PreviewConfigError);

    // Dedicated read-only user accepted
    expect(() =>
      validateMongoReadOnlyConfig(cfg, {
        MONGO_RO_URI: 'mongodb+srv://demo_ro:ro-pass@cluster.example/demo?readOnly=true',
      }),
    ).not.toThrow();
  });

  it('AC-14: buildPreviewHostname generates <tenant>.t<todo>.<domain> without -r<round> (single route per todo)', () => {
    const withTenant = parsePreviewConfig(
      basePreviewRaw({ tenantHostPrefix: 'demo', previewBaseDomain: '10.0.0.5.sslip.io', basePath: '/demo' }),
      'sessions[0].preview',
    );
    const host1 = buildPreviewHostname(withTenant, 116, 'demo-web');
    expect(host1).toBe('demo.t116.10.0.0.5.sslip.io');
    expect(host1).not.toMatch(/-r\d+/);

    const withoutTenant = parsePreviewConfig(
      basePreviewRaw({ previewBaseDomain: '10.0.0.5.sslip.io' }),
      'sessions[0].preview',
    );
    expect(buildPreviewHostname(withoutTenant, 42, 'demo-web')).toBe('demo-web.t42.10.0.0.5.sslip.io');
    expect(buildPreviewUrl(host1, 9543, '/demo/')).toBe('https://demo.t116.10.0.0.5.sslip.io:9543/demo');
    expect(buildPreviewUrl(host1, 443, '')).toBe('https://demo.t116.10.0.0.5.sslip.io');
  });

  it('AC-17(b): rotateBasicAuthCredentials generates a new password, updates rotatedAt, and keeps 0600', () => {
    const t0 = Date.parse('2026-11-01T00:00:00.000Z');
    const created = ensureBasicAuthCredentials(home, {
      username: 'intec-preview',
      hashPassword: (pw) => `hash:${pw}`,
      now: t0,
    });
    const authFile = basicAuthCredentialsPath(home);
    expect(fs.statSync(authFile).mode & 0o777).toBe(0o600);
    expect(created.hash).toBe(`hash:${created.password}`);
    expect(isBasicAuthRotationDue(created, t0 + 10 * 24 * 3600 * 1000)).toBe(false);
    expect(isBasicAuthRotationDue(created, t0 + 31 * 24 * 3600 * 1000)).toBe(true);

    const t1 = t0 + 31 * 24 * 3600 * 1000;
    const rotated = rotateBasicAuthCredentials(home, {
      hashPassword: (pw) => `hash:${pw}`,
      now: t1,
    });
    expect(fs.statSync(authFile).mode & 0o777).toBe(0o600);
    expect(rotated.username).toBe('intec-preview');
    expect(rotated.password).not.toBe(created.password);
    expect(rotated.hash).toBe(`hash:${rotated.password}`);
    expect(rotated.createdAt).toBe(created.createdAt);
    expect(rotated.rotatedAt).toBe(new Date(t1).toISOString());

    const reloaded = loadBasicAuthCredentials(home);
    expect(reloaded.error).toBeNull();
    expect(reloaded.credentials?.password).toBe(rotated.password);
  });

  it('AC-49: rejects legacy coolify: key with PreviewConfigError and keeps non-preview projects unaffected', () => {
    const legacyKey = ['cool', 'ify'].join('');
    fs.writeFileSync(
      registryPath(home),
      YAML.stringify({
        version: 1,
        sessions: [
          {
            name: 'demo-web',
            cwd: '/tmp/demo-web',
            role: 'dev',
            [legacyKey]: { appUuid: 'uuid-1', httpsPort: 9443 },
          },
        ],
      }),
    );

    expect(() => loadRegistry(home)).toThrow(PreviewConfigError);
    expect(() => loadRegistry(home)).toThrow(/preview:/);
    expect(() => assertNoLegacyProviderKey({ [legacyKey]: {} }, 'sessions[0]')).toThrow(PreviewConfigError);

    // Removed fields inside preview: also rejected cleanly
    for (const removedField of ['appUuid', 'fallbackPollMin', 'previewHostTemplate', 'httpsPort']) {
      expect(() =>
        parsePreviewConfig(basePreviewRaw({ [removedField]: 'legacy' }), 'sessions[0].preview'),
      ).toThrow(PreviewConfigError);
    }

    // Non-preview project parses and round-trips cleanly
    fs.writeFileSync(
      registryPath(home),
      YAML.stringify({
        version: 1,
        sessions: [
          {
            name: 'be',
            cwd: '/tmp/be',
            role: 'dev',
            runner: { agent: 'pi', model: 'litellm/default' },
          },
        ],
      }),
    );
    const reg = loadRegistry(home);
    expect(reg?.sessions).toHaveLength(1);
    expect(reg?.sessions[0].name).toBe('be');
    expect(reg?.sessions[0].preview).toBeUndefined();
    saveRegistry(home, reg!);
    const reloaded = loadRegistry(home);
    expect(reloaded?.sessions[0].preview).toBeUndefined();
    expect(reloaded?.sessions[0].runner?.model).toBe('litellm/default');
  });
});

describe('preview-redact (AC-31 & GAP-11)', () => {
  it('AC-31: redactSecrets masks all GAP-11 secret patterns', () => {
    const sample = [
      'API_SECRET=super-secret-value',
      'GITHUB_TOKEN="ghp_1234567890abcdef"',
      "DB_PASSWORD='my-db-password'",
      'SIGNING_KEY=hmac-key-999',
      'SENTRY_DSN=https://abc@sentry.io/1',
      'SERVICE_URI=https://internal.example/v1',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'Authorization: Basic aW50ZWMtcHJldmlldzpzZWNyZXQ=',
      'Calling with Bearer tok_live_abcdef12345678',
      'Proxy target https://alice:s3cr3tp4ss@preview.example.com:9543/api',
      'Mongo mongodb+srv://demo_ro:roPass@cluster0.mongodb.net/demo?retryWrites=true',
      'Postgres postgres://demo:pgPass@db:5432/demo',
      'Redis redis://:redisPass@cache:6379/0',
      'Plain visible line: build step 3/8 ok',
    ].join('\n');

    const redacted = redactSecrets(sample, ['custom-runtime-secret']);
    for (const secret of [
      'super-secret-value',
      'ghp_1234567890abcdef',
      'my-db-password',
      'hmac-key-999',
      'https://abc@sentry.io/1',
      'https://internal.example/v1',
      'eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'aW50ZWMtcHJldmlldzpzZWNyZXQ=',
      'tok_live_abcdef12345678',
      'alice:s3cr3tp4ss',
      'roPass@cluster0.mongodb.net',
      'pgPass@db:5432',
      'redisPass@cache:6379',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('Plain visible line: build step 3/8 ok');
    expect(redactSecrets('leaked custom-runtime-secret here', ['custom-runtime-secret'])).toBe('leaked [REDACTED] here');
  });

  it('AC-31: writes 0600 logs outside worktree, caps tail at 2 MB with redaction, and deletes on cleanup', () => {
    const worktree = path.join(home, 'worktree');
    fs.mkdirSync(worktree, { recursive: true });

    const logFile = previewLogPath(home, 116, 1);
    expect(logFile.startsWith(worktree)).toBe(false);
    expect(logFile).toBe(path.join(home, '.config', 'intec', 'preview-logs', '116-r1.log'));

    const fillerLine = 'step: compiling module chunk ok 0123456789abcdef\n';
    const headSecret = 'HEAD_SECRET=early-secret-should-be-dropped\n';
    const tailSecret = 'TAIL_TOKEN=ghp_tailSecretToken999\nAuthorization: Bearer secretBearerToken99\n';
    const repeatCount = Math.ceil((PREVIEW_LOG_MAX_BYTES + 256 * 1024) / fillerLine.length);
    const bigContent = `${headSecret}${fillerLine.repeat(repeatCount)}${tailSecret}`;

    const written = writePreviewLog(home, 116, 1, bigContent);
    expect(written).toBe(logFile);
    expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(worktree)).toEqual([]);

    const tail = readTailLog(logFile);
    expect(tail.truncated).toBe(true);
    expect(tail.totalBytes).toBeGreaterThan(PREVIEW_LOG_MAX_BYTES);
    expect(Buffer.byteLength(tail.log, 'utf-8')).toBeLessThanOrEqual(PREVIEW_LOG_MAX_BYTES);
    expect(tail.log).not.toContain('early-secret-should-be-dropped');
    expect(tail.log).not.toContain('ghp_tailSecretToken999');
    expect(tail.log).not.toContain('secretBearerToken99');
    expect(tail.log).toContain('TAIL_TOKEN=[REDACTED]');
    expect(tail.log).toContain('Authorization: Bearer [REDACTED]');

    const lastLines = readTailLogLines(logFile, 5);
    expect(lastLines.length).toBeLessThanOrEqual(5);
    expect(lastLines.join('\n')).not.toContain('ghp_tailSecretToken999');

    writePreviewLog(home, 116, 2, 'round 2 log\n');
    writePreviewLog(home, 117, 1, 'other todo log\n');

    expect(deletePreviewLogs(home, 116, 1)).toBe(1);
    expect(fs.existsSync(previewLogPath(home, 116, 1))).toBe(false);
    expect(fs.existsSync(previewLogPath(home, 116, 2))).toBe(true);

    expect(deletePreviewLogs(home, 116)).toBe(1);
    expect(fs.existsSync(previewLogPath(home, 116, 2))).toBe(false);
    expect(fs.existsSync(previewLogPath(home, 117, 1))).toBe(true);
  });
});
