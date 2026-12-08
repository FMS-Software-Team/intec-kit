import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { expandHome } from './paths.js';

/**
 * The queue talks to Coolify over its REST API only. This module owns the three things the queue
 * needs: the per-machine connection, the per-project `coolify:` block, and a thin adapter that can
 * create/list a preview, read/cancel a deployment and delete a preview. It deliberately has NO
 * method that writes env vars or edits an application: only the onboarding skill may change app
 * config (R13).
 */

export const COOLIFY_DEFAULT_MAX_TEST_ROUNDS = 3;
export const COOLIFY_DEFAULT_PREVIEW_TIMEOUT_MIN = 40;
export const COOLIFY_DEFAULT_FALLBACK_POLL_MIN = 5;
export const COOLIFY_MAX_TEST_ROUNDS = 10;
export const COOLIFY_MAX_PREVIEW_TIMEOUT_MIN = 24 * 60;
export const COOLIFY_MAX_FALLBACK_POLL_MIN = 120;
export const COOLIFY_DEFAULT_HTTPS_PORT = 443;
export const TOKEN_EXPIRY_WARN_DAYS = 7;

/** One project's opt-in block inside `projects.yaml`; every optional field has a documented default. */
export interface CoolifyProjectConfig {
  appUuid: string;
  /** Tester runs allowed per todo; a FAIL on the last one blocks (R9). */
  maxTestRounds: number;
  /** Ceiling of one preview build, in minutes (single definition, R7). */
  previewTimeoutMin: number;
  /** How often a queue pass polls the deployment when no webhook arrives (R6). */
  fallbackPollMin: number;
  /** Base path the app is served under (`/tms`; blank when it sits at the root). */
  basePath: string;
  /** Path the preview must answer 2xx on; defaults to `basePath` or `/`. */
  healthPath: string;
  httpsPort: number;
  /** Host template, e.g. `intectest.pr{{pr_id}}.tms-web.example.test`. */
  previewHostTemplate?: string;
  /** Tenant code the host's first label must carry; also a valid DNS label. */
  tenantHostPrefix?: string;
  /** JSON file holding the test account; the only place the credentials live (R2b). */
  testAccountFile: string;
  /** Slot key: one tester at a time per test backend (D7). */
  testBackend: string;
  /** Plain-text areas the tester must not modify. */
  forbiddenAreas: string[];
  /** Optional form-login endpoint the smoke probe may use; absent skips the login half of the probe. */
  loginPath?: string;
  /** Base branch a draft PR targets. */
  base: string;
}

export class CoolifyConfigError extends Error {}

function asMapping(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CoolifyConfigError(`${where} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new CoolifyConfigError(`${where} must be a non-empty string`);
  return value.trim();
}

function integerInRange(value: unknown, where: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new CoolifyConfigError(`${where} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** `''`, `/` or `/base`; a trailing slash is dropped so concatenation is predictable. */
export function normalizeBasePath(value: unknown, where: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new CoolifyConfigError(`${where} must be a string such as "/tms"`);
  const trimmed = value.trim();
  if (!trimmed || trimmed === '/') return '';
  if (!trimmed.startsWith('/')) throw new CoolifyConfigError(`${where} must start with "/" (got "${trimmed}")`);
  return trimmed.replace(/\/+$/, '');
}

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** A tenant code becomes the first hostname label, so it must be a legal DNS label. */
export function assertDnsLabel(value: string, where: string): string {
  if (value.length > 63 || !DNS_LABEL.test(value)) {
    throw new CoolifyConfigError(`${where} must be a valid DNS label (lowercase letters, digits, "-"), got "${value}"`);
  }
  return value;
}

export function parseCoolifyConfig(raw: unknown, where: string): CoolifyProjectConfig {
  const o = asMapping(raw, where);
  const basePath = normalizeBasePath(o.basePath, `${where}.basePath`);
  const healthRaw = o.healthPath;
  const healthPath = healthRaw === undefined || healthRaw === null
    ? (basePath || '/')
    : nonEmptyString(healthRaw, `${where}.healthPath`);
  if (!healthPath.startsWith('/')) throw new CoolifyConfigError(`${where}.healthPath must start with "/"`);
  const template = o.previewHostTemplate === undefined || o.previewHostTemplate === null
    ? undefined
    : nonEmptyString(o.previewHostTemplate, `${where}.previewHostTemplate`);
  const tenant = o.tenantHostPrefix === undefined || o.tenantHostPrefix === null
    ? undefined
    : assertDnsLabel(nonEmptyString(o.tenantHostPrefix, `${where}.tenantHostPrefix`), `${where}.tenantHostPrefix`);
  if (!template && !tenant) {
    throw new CoolifyConfigError(`${where} needs previewHostTemplate or tenantHostPrefix to build the preview URL`);
  }
  const areas = o.forbiddenAreas ?? [];
  if (!Array.isArray(areas)) throw new CoolifyConfigError(`${where}.forbiddenAreas must be a list of strings`);
  const forbiddenAreas = areas.map((area, i) => nonEmptyString(area, `${where}.forbiddenAreas[${i}]`));
  const port = o.httpsPort === undefined || o.httpsPort === null
    ? COOLIFY_DEFAULT_HTTPS_PORT
    : integerInRange(o.httpsPort, `${where}.httpsPort`, 1, 65535, COOLIFY_DEFAULT_HTTPS_PORT);
  return {
    appUuid: nonEmptyString(o.appUuid, `${where}.appUuid`),
    maxTestRounds: integerInRange(
      o.maxTestRounds, `${where}.maxTestRounds`, 1, COOLIFY_MAX_TEST_ROUNDS, COOLIFY_DEFAULT_MAX_TEST_ROUNDS,
    ),
    previewTimeoutMin: integerInRange(
      o.previewTimeoutMin, `${where}.previewTimeoutMin`, 1, COOLIFY_MAX_PREVIEW_TIMEOUT_MIN,
      COOLIFY_DEFAULT_PREVIEW_TIMEOUT_MIN,
    ),
    fallbackPollMin: integerInRange(
      o.fallbackPollMin, `${where}.fallbackPollMin`, 1, COOLIFY_MAX_FALLBACK_POLL_MIN,
      COOLIFY_DEFAULT_FALLBACK_POLL_MIN,
    ),
    basePath,
    healthPath,
    httpsPort: port,
    ...(template ? { previewHostTemplate: template } : {}),
    ...(tenant ? { tenantHostPrefix: tenant } : {}),
    testAccountFile: nonEmptyString(o.testAccountFile, `${where}.testAccountFile`),
    testBackend: nonEmptyString(o.testBackend, `${where}.testBackend`),
    forbiddenAreas,
    ...(o.loginPath === undefined || o.loginPath === null
      ? {}
      : { loginPath: nonEmptyString(o.loginPath, `${where}.loginPath`) }),
    base: o.base === undefined || o.base === null ? 'main' : nonEmptyString(o.base, `${where}.base`),
  };
}

/** `https://host[:port][basePath]`; the port is dropped only for the default 443. */
export function previewBaseUrl(host: string, config: Pick<CoolifyProjectConfig, 'httpsPort' | 'basePath'>): string {
  const port = config.httpsPort === 443 ? '' : `:${config.httpsPort}`;
  return `https://${host}${port}${config.basePath}`;
}

/** `{{pr_id}}` is required in a template; `{{domain}}` is substituted when the project names one. */
export function previewHost(config: CoolifyProjectConfig, prId: number, domain?: string | null): string | null {
  if (!config.previewHostTemplate) return null;
  let host = config.previewHostTemplate.replace(/\{\{\s*pr_id\s*\}\}/g, String(prId));
  if (domain) host = host.replace(/\{\{\s*domain\s*\}\}/g, domain);
  // A template that still carries a placeholder cannot produce a usable URL.
  return host.includes('{{') ? null : host;
}

// ---------------------------------------------------------------------------
// the per-machine connection (R2)

export interface CoolifyConnection {
  version: 1;
  /** Base URL of the instance, without `/api/v1`. */
  url: string;
  apiToken: string;
  /** Token the `POST /hooks/coolify/<token>` route accepts; changing it revokes the old one. */
  webhookToken?: string;
  /** ISO date the API token expires, when the instance reports one. */
  tokenExpiresAt?: string | null;
  updatedAt: string;
}

export interface CoolifyConnectionRead {
  connection: CoolifyConnection | null;
  /** Why the file is unusable; a queue pass must not read that as "this machine has no Coolify". */
  error: string | null;
}

export function coolifyConnectionPath(home: string): string {
  return path.join(home, '.config', 'intec', 'coolify.json');
}

export function loadCoolifyConnection(home: string): CoolifyConnectionRead {
  const file = coolifyConnectionPath(home);
  if (!fs.existsSync(file)) return { connection: null, error: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    if (raw.version !== 1) throw new Error(`unsupported version ${String(raw.version)} (expected 1)`);
    if (typeof raw.url !== 'string' || !/^https?:\/\//.test(raw.url)) throw new Error('url must start with http:// or https://');
    if (typeof raw.apiToken !== 'string' || !raw.apiToken) throw new Error('apiToken is required');
    return {
      connection: {
        version: 1,
        url: raw.url.replace(/\/+$/, ''),
        apiToken: raw.apiToken,
        ...(typeof raw.webhookToken === 'string' && raw.webhookToken ? { webhookToken: raw.webhookToken } : {}),
        tokenExpiresAt: typeof raw.tokenExpiresAt === 'string' && raw.tokenExpiresAt ? raw.tokenExpiresAt : null,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
      },
      error: null,
    };
  } catch (e) {
    return { connection: null, error: `${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Temp file + rename with 0600 from the first byte, like the dashboard password file. */
export function saveCoolifyConnection(home: string, input: Omit<CoolifyConnection, 'version' | 'updatedAt'>): string {
  const file = coolifyConnectionPath(home);
  const connection: CoolifyConnection = {
    version: 1,
    url: input.url.replace(/\/+$/, ''),
    apiToken: input.apiToken,
    ...(input.webhookToken ? { webhookToken: input.webhookToken } : {}),
    tokenExpiresAt: input.tokenExpiresAt ?? null,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(connection, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

/** `••••1234`: enough to recognise which token is stored, never enough to use it. */
export function maskToken(token: string | undefined | null): string {
  if (!token) return '';
  const tail = token.slice(-4);
  return `••••${tail}`;
}

export interface CoolifyConnectionView {
  configured: boolean;
  url: string | null;
  apiTokenMasked: string | null;
  webhookTokenMasked: string | null;
  tokenExpiresAt: string | null;
  /** True inside the warning window, so the dashboard can show it. */
  expiringSoon: boolean;
  updatedAt: string | null;
  error: string | null;
}

/** The dashboard shape: never the tokens (R2). */
export function connectionView(read: CoolifyConnectionRead, now = Date.now()): CoolifyConnectionView {
  if (read.error) {
    return {
      configured: false, url: null, apiTokenMasked: null, webhookTokenMasked: null,
      tokenExpiresAt: null, expiringSoon: false, updatedAt: null, error: read.error,
    };
  }
  const conn = read.connection;
  if (!conn) {
    return {
      configured: false, url: null, apiTokenMasked: null, webhookTokenMasked: null,
      tokenExpiresAt: null, expiringSoon: false, updatedAt: null, error: null,
    };
  }
  return {
    configured: true,
    url: conn.url,
    apiTokenMasked: maskToken(conn.apiToken),
    webhookTokenMasked: maskToken(conn.webhookToken),
    tokenExpiresAt: conn.tokenExpiresAt ?? null,
    expiringSoon: tokenExpiringSoon(conn, now),
    updatedAt: conn.updatedAt,
    error: null,
  };
}

export function tokenExpiringSoon(connection: CoolifyConnection, now = Date.now()): boolean {
  if (!connection.tokenExpiresAt) return false;
  const at = Date.parse(connection.tokenExpiresAt);
  if (!Number.isFinite(at)) return false;
  return at - now <= TOKEN_EXPIRY_WARN_DAYS * 24 * 3600 * 1000;
}

/** Constant-time token check; a missing or wrong token never reveals which half was wrong. */
export function webhookTokenMatches(expected: string | null | undefined, given: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(expected, 'utf-8');
  const b = Buffer.from(given, 'utf-8');
  // timingSafeEqual throws on a length mismatch, so compare a fixed-width digest instead.
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(left, right);
}

// ---------------------------------------------------------------------------
// the REST adapter (R13)

export type DeploymentStatus = 'queued' | 'in_progress' | 'finished' | 'failed' | 'cancelled-by-user' | 'unknown';

export interface PreviewCreateResult {
  deploymentUuid: string;
  previewUrl: string | null;
}

export interface DeploymentInfo {
  uuid: string;
  status: DeploymentStatus;
  commit: string | null;
  pullRequestId: number | null;
  deploymentUrl: string | null;
  appUuid: string | null;
}

export type CoolifyErrorKind = 'auth' | 'not-found' | 'network' | 'http';

export class CoolifyApiError extends Error {
  constructor(message: string, readonly kind: CoolifyErrorKind, readonly status: number | null = null) {
    super(message);
  }
}

/**
 * Every method the queue may call. There is intentionally no `updateApplication`, `setEnv`, or any
 * other mutation: R13 is enforced by this surface, not by discipline at the call site.
 */
export interface CoolifyAdapter {
  createPreview(appUuid: string, input: { pullRequestId: number; commit: string; force?: boolean }): Promise<PreviewCreateResult>;
  getDeployment(deploymentUuid: string): Promise<DeploymentInfo>;
  cancelDeployment(deploymentUuid: string): Promise<void>;
  /** Returns `missing` for a 404, which the cleanup treats as already deleted (R11). */
  deletePreview(appUuid: string, pullRequestId: number): Promise<'deleted' | 'missing'>;
  version(): Promise<string>;
}

/** The small slice of `fetch` the adapter uses; tests can supply any object with this shape. */
export interface HttpResponseLike {
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<HttpResponseLike>;

function asStatus(value: unknown): DeploymentStatus {
  return value === 'queued' || value === 'in_progress' || value === 'finished' || value === 'failed'
    || value === 'cancelled-by-user'
    ? value
    : 'unknown';
}

function pickNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  }
  return null;
}

function pickString(...values: unknown[]): string | null {
  for (const value of values) if (typeof value === 'string' && value) return value;
  return null;
}

/** One HTTP client for the documented v4 API; tests inject a fake server and a fake fetch. */
export function httpCoolifyAdapter(
  connection: CoolifyConnection,
  fetchImpl?: FetchLike,
): CoolifyAdapter {
  // SAFETY: Node 20 always provides a global fetch with this shape; the cast only narrows the
  // DOM-less lib set this project compiles against, not the runtime behaviour.
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => (globalThis as unknown as { fetch: FetchLike }).fetch(url, init));
  const base = `${connection.url}/api/v1`;
  const headers = {
    authorization: `Bearer ${connection.apiToken}`,
    accept: 'application/json',
    'content-type': 'application/json',
  };

  async function call(method: string, route: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    let response: HttpResponseLike;
    try {
      response = await doFetch(`${base}${route}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new CoolifyApiError(`Không gọi được Coolify: ${e instanceof Error ? e.message : String(e)}`, 'network');
    }
    if (response.status === 401 || response.status === 403) {
      throw new CoolifyApiError('Coolify từ chối token (401/403)', 'auth', response.status);
    }
    const text = await response.text();
    let json: unknown = null;
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (response.status === 404) throw new CoolifyApiError('Coolify không tìm thấy tài nguyên (404)', 'not-found', 404);
    if (response.status < 200 || response.status >= 300) {
      throw new CoolifyApiError(`Coolify trả HTTP ${response.status}`, 'http', response.status);
    }
    return { status: response.status, json };
  }

  return {
    async createPreview(appUuid, input) {
      const { json } = await call('POST', `/applications/${encodeURIComponent(appUuid)}/previews`, {
        pull_request_id: input.pullRequestId,
        git_type: 'github',
        commit: input.commit,
        ...(input.force === undefined ? {} : { force: input.force }),
        deploy: true,
      });
      const o = (json ?? {}) as Record<string, unknown>;
      const deploymentUuid = pickString(o.deployment_uuid, o.deploymentUuid, (o as { deployment?: { uuid?: string } }).deployment?.uuid);
      if (!deploymentUuid) throw new CoolifyApiError('Coolify không trả deployment_uuid cho preview', 'http');
      const previewUrl = pickString(o.preview_url, o.previewUrl, o.url, o.fqdn, o.domain);
      return { deploymentUuid, previewUrl };
    },
    async getDeployment(uuid) {
      const { json } = await call('GET', `/deployments/${encodeURIComponent(uuid)}`);
      const o = (json ?? {}) as Record<string, unknown>;
      return {
        uuid,
        status: asStatus(o.status),
        commit: pickString(o.commit, o.git_commit_sha),
        pullRequestId: pickNumber(o.pull_request_id, o.pullRequestId),
        deploymentUrl: pickString(o.deployment_url, o.deploymentUrl, o.logs_url),
        appUuid: pickString(o.application_uuid, o.applicationUuid),
      };
    },
    async cancelDeployment(uuid) {
      await call('POST', `/deployments/${encodeURIComponent(uuid)}/cancel`);
    },
    async deletePreview(appUuid, pullRequestId) {
      try {
        await call('DELETE', `/applications/${encodeURIComponent(appUuid)}/previews/${encodeURIComponent(String(pullRequestId))}`);
        return 'deleted';
      } catch (e) {
        if (e instanceof CoolifyApiError && e.kind === 'not-found') return 'missing';
        throw e;
      }
    },
    async version() {
      const { json } = await call('GET', '/version');
      const o = (json ?? {}) as Record<string, unknown>;
      return pickString(o.version, o.hash) ?? 'unknown';
    },
  };
}

/** The adapter for `GET /api/v1/deployments/{uuid}` when the deployment app is unknown: ignored. */
export function deploymentBelongsTo(deployment: DeploymentInfo, appUuid: string, prId: number): boolean {
  if (deployment.appUuid && deployment.appUuid !== appUuid) return false;
  if (deployment.pullRequestId !== null && deployment.pullRequestId !== prId) return false;
  return true;
}

// ---------------------------------------------------------------------------
// webhook events (R5): a bounded store the queue pass consumes

export interface CoolifyEvent {
  /** `<deployment_uuid>|<status>`; duplicates of one event are dropped on write. */
  key: string;
  at: string;
  applicationUuid: string | null;
  deploymentUuid: string;
  pullRequestId: number | null;
  status: DeploymentStatus;
  commit: string | null;
  deploymentUrl: string | null;
}

export interface CoolifyEventStore {
  version: 1;
  events: CoolifyEvent[];
}

/** Bounded so a chatty instance can never grow the file without limit. */
export const COOLIFY_EVENT_MAX = 500;
export const COOLIFY_EVENT_TTL_MS = 24 * 3600 * 1000;

export function coolifyEventsPath(home: string): string {
  return path.join(home, '.config', 'intec', 'coolify-events.json');
}

export function loadCoolifyEvents(home: string): CoolifyEventStore {
  const file = coolifyEventsPath(home);
  if (!fs.existsSync(file)) return { version: 1, events: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<CoolifyEventStore>;
    if (raw.version !== 1 || !Array.isArray(raw.events)) return { version: 1, events: [] };
    const events = raw.events.filter((event): event is CoolifyEvent => Boolean(
      event && typeof event === 'object' && typeof event.key === 'string' && typeof event.deploymentUuid === 'string',
    ));
    return { version: 1, events };
  } catch {
    // A corrupt store must not stop the queue; polling still decides, so it is treated as empty.
    return { version: 1, events: [] };
  }
}

export function saveCoolifyEvents(home: string, store: CoolifyEventStore): string {
  const file = coolifyEventsPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return file;
}

/** Trims old events and keeps the newest `COOLIFY_EVENT_MAX`; the key makes a write idempotent. */
export function recordCoolifyEvent(home: string, input: Omit<CoolifyEvent, 'key' | 'at'> & { at?: string }, now = Date.now()): boolean {
  const store = loadCoolifyEvents(home);
  const key = `${input.deploymentUuid}|${input.status}`;
  if (store.events.some((event) => event.key === key)) return false;
  const cutoff = now - COOLIFY_EVENT_TTL_MS;
  const fresh = store.events.filter((event) => {
    const at = Date.parse(event.at);
    return !Number.isFinite(at) || at >= cutoff;
  });
  fresh.push({ ...input, key, at: input.at ?? new Date(now).toISOString() });
  const events = fresh.slice(-COOLIFY_EVENT_MAX);
  saveCoolifyEvents(home, { version: 1, events });
  return true;
}

/** Drops the events a pass has consumed, so a replayed one is never acted on twice. */
export function consumeCoolifyEvents(home: string, keys: readonly string[]): void {
  if (keys.length === 0) return;
  const store = loadCoolifyEvents(home);
  const drop = new Set(keys);
  const events = store.events.filter((event) => !drop.has(event.key));
  if (events.length !== store.events.length) saveCoolifyEvents(home, { version: 1, events });
}

/**
 * A webhook payload from Coolify v4 (`deployment.status.changed`) or a plain deployment object.
 * Unknown shapes are rejected instead of being guessed at, so an unrecognised event is logged.
 */
export interface ParsedWebhook {
  applicationUuid: string | null;
  deploymentUuid: string;
  pullRequestId: number | null;
  status: DeploymentStatus;
  commit: string | null;
  deploymentUrl: string | null;
}

export function parseCoolifyWebhook(payload: unknown): ParsedWebhook {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('payload must be a JSON object');
  const o = payload as Record<string, unknown>;
  const application = (o.application ?? {}) as Record<string, unknown>;
  const deployment = (o.deployment ?? {}) as Record<string, unknown>;
  const deploymentUuid = pickString(o.deployment_uuid, o.deploymentUuid, deployment.uuid);
  if (!deploymentUuid) throw new Error('payload carries no deployment_uuid');
  const status = asStatus(pickString(o.status, o.deployment_status, deployment.status));
  if (status === 'unknown') throw new Error('payload carries no known deployment status');
  return {
    applicationUuid: pickString(o.application_uuid, o.applicationUuid, application.uuid),
    deploymentUuid,
    pullRequestId: pickNumber(o.pull_request_id, o.pullRequestId, deployment.pull_request_id),
    status,
    commit: pickString(o.commit, o.git_commit_sha, deployment.commit),
    deploymentUrl: pickString(o.deployment_url, o.deploymentUrl, deployment.url),
  };
}

/** Expands `~` against the machine home, so a registry entry can name a portable path. */
export function resolveTestAccountFile(file: string, home: string): string {
  return expandHome(file, home);
}

export interface TestAccount {
  username: string;
  password: string;
}

/** The one place project credentials live; a missing or malformed file blocks as `coolify-config`. */
export function loadTestAccount(file: string): { account: TestAccount | null; error: string | null } {
  if (!fs.existsSync(file)) return { account: null, error: `không thấy file tài khoản test ${file}` };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    if (typeof raw.username !== 'string' || !raw.username) throw new Error('username is required');
    if (typeof raw.password !== 'string' || !raw.password) throw new Error('password is required');
    return { account: { username: raw.username, password: raw.password }, error: null };
  } catch (e) {
    return { account: null, error: `${file}: ${e instanceof Error ? e.message : String(e)} — sửa file rồi chạy lại` };
  }
}

/** A short, stable fingerprint of the env var names and values a tester was given. */
export function envFingerprint(env: Record<string, string>): string {
  const names = Object.keys(env).sort();
  const material = names.map((name) => `${name}=${env[name]}`).join('\n');
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 16);
}
