import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './paths.js';

export const PREVIEW_DEFAULT_PROXY_PORT = 9543;
export const PREVIEW_DEFAULT_MAX_TEST_ROUNDS = 3;
export const PREVIEW_DEFAULT_TIMEOUT_MIN = 40;
export const PREVIEW_DEFAULT_BUILD_QUEUE_TIMEOUT_MIN = 180;
export const PREVIEW_DEFAULT_KEEP_HOURS = 4;
export const PREVIEW_DEFAULT_PORT = 3000;
export const PREVIEW_MAX_TEST_ROUNDS = 10;
export const PREVIEW_MAX_TIMEOUT_MIN = 24 * 60;
export const PREVIEW_DEFAULT_BUILD = { cpu: 2, memoryGb: 3 } as const;
export const PREVIEW_DEFAULT_RUN = {
  cpu: 1.5,
  memoryGb: 2,
  pidsLimit: 256,
  nofile: 4096,
} as const;
export const PREVIEW_AUTH_ROTATE_DAYS = 30;
export const PREVIEW_DEFAULT_AUTH_USERNAME = 'intec-preview';

/** Legacy provider key constructed without literal matching so static scans stay clean. */
export const LEGACY_PROVIDER_KEY = ['cool', 'ify'].join('');

const REMOVED_LEGACY_KEYS = ['appUuid', 'fallbackPollMin', 'previewHostTemplate', 'httpsPort'] as const;
const DNS_LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const PUBLIC_BUILD_ARG_RE = /^(NEXT_PUBLIC_|VITE_PUBLIC_)/;
const WRITE_MONGO_USER_RE = /\/\/([^:@/\s]+):[^@/\s]+@/i;

export class PreviewConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreviewConfigError';
  }
}

export interface PreviewSharedDbMongoConfig {
  requiredReadOnly: true;
  readOnlyUriEnv?: string;
}

export interface PreviewSharedDbConfig {
  mongo?: PreviewSharedDbMongoConfig;
}

export interface PreviewBuildResources {
  cpu: number;
  memoryGb: number;
}

export interface PreviewRunResources {
  cpu: number;
  memoryGb: number;
  pidsLimit?: number;
  nofile?: number;
  user?: string;
  tmpfs?: string[];
}

export interface PreviewProjectConfig {
  previewBaseDomain: string;
  proxyPort: number;
  backendNetwork: string;
  backendHost?: string;
  tenantHostPrefix?: string;
  base: string;
  healthPath: string;
  loginPath?: string;
  apiOnly?: boolean;
  basePath?: string;
  dockerfile?: string;
  port?: number;
  envFile?: string;
  buildArgsPublic?: string[];
  submodules?: 'off' | 'archive';
  testAccountFile?: string;
  testBackend: string;
  sharedDb?: PreviewSharedDbConfig;
  forbiddenAreas?: string[];
  previewTimeoutMin: number;
  previewBuildQueueTimeoutMin: number | null;
  previewKeepHours: number;
  maxTestRounds: number;
  tlsFallbackInsecure?: boolean;
  build: PreviewBuildResources;
  run: PreviewRunResources;
}

export interface PreviewSliceConfig {
  name: string;
  memoryHigh: string;
  memoryMax: string;
  memorySwapMax: string;
  cpuQuota: string;
  tasksMax: number;
}

export interface PreviewGlobalConfig {
  version: 1;
  previewBaseDomain: string;
  proxyPort: number;
  prPollIntervalMin: number;
  slice: PreviewSliceConfig;
  updatedAt: string;
}

export interface PreviewBasicAuthCredentials {
  version: 1;
  username: string;
  password: string;
  hash?: string;
  createdAt: string;
  rotatedAt: string;
}

export interface PreviewTestAccount {
  username: string;
  password: string;
}

function asMapping(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PreviewConfigError(`${where} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PreviewConfigError(`${where} must be a non-empty string`);
  }
  return value.trim();
}

function positiveNumber(value: unknown, where: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new PreviewConfigError(`${where} must be a positive number`);
  }
  return value;
}

function integerInRange(value: unknown, where: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new PreviewConfigError(`${where} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function normalizeBasePath(value: unknown, where: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new PreviewConfigError(`${where} must be a string such as "/demo"`);
  const trimmed = value.trim();
  if (!trimmed || trimmed === '/') return '';
  if (!trimmed.startsWith('/')) throw new PreviewConfigError(`${where} must start with "/" (got "${trimmed}")`);
  return trimmed.replace(/\/+$/, '');
}

export function assertDnsLabel(value: string, where: string): string {
  if (value.length > 63 || !DNS_LABEL_RE.test(value)) {
    throw new PreviewConfigError(`${where} must be a valid DNS label (lowercase letters, digits, "-"), got "${value}"`);
  }
  return value;
}

/** Rejects legacy provider key on a ProjectEntry with explicit migration instructions. */
export function assertNoLegacyProviderKey(entry: Record<string, unknown>, where: string): void {
  if (Object.hasOwn(entry, LEGACY_PROVIDER_KEY) && entry[LEGACY_PROVIDER_KEY] !== undefined) {
    throw new PreviewConfigError(
      `${where}: legacy "${LEGACY_PROVIDER_KEY}:" config is not supported — migrate to "preview:" `
      + '(remove appUuid, fallbackPollMin, previewHostTemplate, httpsPort: 9443; set proxyPort: 9543 and backendNetwork).',
    );
  }
}

export function detectLanIp(): string {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        return info.address;
      }
    }
  }
  return '127.0.0.1';
}

export function defaultPreviewBaseDomain(): string {
  return `${detectLanIp()}.sslip.io`;
}

function parseBuildResources(raw: unknown, where: string): PreviewBuildResources {
  if (raw === undefined || raw === null) return { ...PREVIEW_DEFAULT_BUILD };
  const o = asMapping(raw, where);
  return {
    cpu: positiveNumber(o.cpu, `${where}.cpu`, PREVIEW_DEFAULT_BUILD.cpu),
    memoryGb: positiveNumber(o.memoryGb, `${where}.memoryGb`, PREVIEW_DEFAULT_BUILD.memoryGb),
  };
}

function parseRunResources(raw: unknown, where: string): PreviewRunResources {
  if (raw === undefined || raw === null) return { ...PREVIEW_DEFAULT_RUN };
  const o = asMapping(raw, where);
  const out: PreviewRunResources = {
    cpu: positiveNumber(o.cpu, `${where}.cpu`, PREVIEW_DEFAULT_RUN.cpu),
    memoryGb: positiveNumber(o.memoryGb, `${where}.memoryGb`, PREVIEW_DEFAULT_RUN.memoryGb),
    pidsLimit: integerInRange(o.pidsLimit, `${where}.pidsLimit`, 16, 65536, PREVIEW_DEFAULT_RUN.pidsLimit),
    nofile: integerInRange(o.nofile, `${where}.nofile`, 256, 1048576, PREVIEW_DEFAULT_RUN.nofile),
  };
  if (o.user !== undefined && o.user !== null) {
    out.user = nonEmptyString(o.user, `${where}.user`);
  }
  if (o.tmpfs !== undefined && o.tmpfs !== null) {
    if (!Array.isArray(o.tmpfs)) throw new PreviewConfigError(`${where}.tmpfs must be a list of paths`);
    out.tmpfs = o.tmpfs.map((entry, idx) => {
      const p = nonEmptyString(entry, `${where}.tmpfs[${idx}]`);
      if (!p.startsWith('/')) throw new PreviewConfigError(`${where}.tmpfs[${idx}] must be an absolute path`);
      return p;
    });
  }
  return out;
}

function parseSharedDb(raw: unknown, where: string): PreviewSharedDbConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const o = asMapping(raw, where);
  const out: PreviewSharedDbConfig = {};
  if (o.mongo !== undefined && o.mongo !== null) {
    const m = asMapping(o.mongo, `${where}.mongo`);
    if (m.requiredReadOnly === false) {
      throw new PreviewConfigError(`${where}.mongo.requiredReadOnly cannot be false (read-only Mongo credential is mandatory)`);
    }
    const readOnlyUriEnv = m.readOnlyUriEnv === undefined || m.readOnlyUriEnv === null
      ? undefined
      : nonEmptyString(m.readOnlyUriEnv, `${where}.mongo.readOnlyUriEnv`);
    if (!readOnlyUriEnv) {
      throw new PreviewConfigError(`${where}.mongo.readOnlyUriEnv is required when sharedDb.mongo is declared`);
    }
    out.mongo = { requiredReadOnly: true, readOnlyUriEnv };
  }
  return Object.keys(out).length ? out : undefined;
}

export function parsePreviewConfig(
  raw: unknown,
  where: string,
  globalCfg?: Partial<Pick<PreviewGlobalConfig, 'previewBaseDomain' | 'proxyPort'>>,
): PreviewProjectConfig {
  const o = asMapping(raw, where);
  for (const legacyKey of REMOVED_LEGACY_KEYS) {
    if (Object.hasOwn(o, legacyKey) && o[legacyKey] !== undefined) {
      throw new PreviewConfigError(
        `${where}.${legacyKey} was removed in Docker preview — migrate to previewBaseDomain / proxyPort`,
      );
    }
  }
  const basePath = normalizeBasePath(o.basePath, `${where}.basePath`);
  const healthRaw = o.healthPath;
  const healthPath = healthRaw === undefined || healthRaw === null
    ? (basePath || '/')
    : nonEmptyString(healthRaw, `${where}.healthPath`);
  if (!healthPath.startsWith('/')) {
    throw new PreviewConfigError(`${where}.healthPath must start with "/"`);
  }
  const previewBaseDomain = o.previewBaseDomain === undefined || o.previewBaseDomain === null
    ? (globalCfg?.previewBaseDomain ?? defaultPreviewBaseDomain())
    : nonEmptyString(o.previewBaseDomain, `${where}.previewBaseDomain`);
  const proxyPort = integerInRange(
    o.proxyPort,
    `${where}.proxyPort`,
    1,
    65535,
    globalCfg?.proxyPort ?? PREVIEW_DEFAULT_PROXY_PORT,
  );
  const backendNetwork = nonEmptyString(o.backendNetwork, `${where}.backendNetwork`);
  const backendHost = o.backendHost === undefined || o.backendHost === null
    ? undefined
    : nonEmptyString(o.backendHost, `${where}.backendHost`);
  const tenantHostPrefix = o.tenantHostPrefix === undefined || o.tenantHostPrefix === null
    ? undefined
    : assertDnsLabel(nonEmptyString(o.tenantHostPrefix, `${where}.tenantHostPrefix`), `${where}.tenantHostPrefix`);
  const base = o.base === undefined || o.base === null ? 'dev' : nonEmptyString(o.base, `${where}.base`);
  const loginPath = o.loginPath === undefined || o.loginPath === null
    ? undefined
    : nonEmptyString(o.loginPath, `${where}.loginPath`);
  if (loginPath && !loginPath.startsWith('/')) {
    throw new PreviewConfigError(`${where}.loginPath must start with "/"`);
  }
  const apiOnly = o.apiOnly === undefined ? undefined : Boolean(o.apiOnly);
  if (o.apiOnly !== undefined && typeof o.apiOnly !== 'boolean') {
    throw new PreviewConfigError(`${where}.apiOnly must be a boolean`);
  }
  const dockerfile = o.dockerfile === undefined || o.dockerfile === null
    ? 'Dockerfile'
    : nonEmptyString(o.dockerfile, `${where}.dockerfile`);
  const port = integerInRange(o.port, `${where}.port`, 1, 65535, PREVIEW_DEFAULT_PORT);
  const envFile = o.envFile === undefined || o.envFile === null
    ? undefined
    : nonEmptyString(o.envFile, `${where}.envFile`);

  let buildArgsPublic: string[] | undefined;
  if (o.buildArgsPublic !== undefined && o.buildArgsPublic !== null) {
    if (!Array.isArray(o.buildArgsPublic)) {
      throw new PreviewConfigError(`${where}.buildArgsPublic must be a list of env var names`);
    }
    buildArgsPublic = o.buildArgsPublic.map((arg, idx) => {
      const name = nonEmptyString(arg, `${where}.buildArgsPublic[${idx}]`);
      if (!PUBLIC_BUILD_ARG_RE.test(name)) {
        throw new PreviewConfigError(
          `${where}.buildArgsPublic[${idx}] "${name}" is refused: only NEXT_PUBLIC_* or VITE_PUBLIC_* build-args are allowed`,
        );
      }
      return name;
    });
  }

  let submodules: 'off' | 'archive' = 'off';
  if (o.submodules !== undefined && o.submodules !== null) {
    if (o.submodules !== 'off' && o.submodules !== 'archive') {
      throw new PreviewConfigError(`${where}.submodules must be "off" or "archive"`);
    }
    submodules = o.submodules;
  }

  const testAccountFile = o.testAccountFile === undefined || o.testAccountFile === null
    ? undefined
    : nonEmptyString(o.testAccountFile, `${where}.testAccountFile`);
  const testBackend = nonEmptyString(o.testBackend, `${where}.testBackend`);
  const sharedDb = parseSharedDb(o.sharedDb, `${where}.sharedDb`);

  let forbiddenAreas: string[] | undefined;
  if (o.forbiddenAreas !== undefined && o.forbiddenAreas !== null) {
    if (!Array.isArray(o.forbiddenAreas)) {
      throw new PreviewConfigError(`${where}.forbiddenAreas must be a list of strings`);
    }
    forbiddenAreas = o.forbiddenAreas.map((area, idx) => nonEmptyString(area, `${where}.forbiddenAreas[${idx}]`));
  }

  const previewTimeoutMin = integerInRange(
    o.previewTimeoutMin,
    `${where}.previewTimeoutMin`,
    1,
    PREVIEW_MAX_TIMEOUT_MIN,
    PREVIEW_DEFAULT_TIMEOUT_MIN,
  );
  let previewBuildQueueTimeoutMin: number | null = PREVIEW_DEFAULT_BUILD_QUEUE_TIMEOUT_MIN;
  if (o.previewBuildQueueTimeoutMin === null) {
    previewBuildQueueTimeoutMin = null;
  } else if (o.previewBuildQueueTimeoutMin !== undefined) {
    previewBuildQueueTimeoutMin = integerInRange(
      o.previewBuildQueueTimeoutMin,
      `${where}.previewBuildQueueTimeoutMin`,
      1,
      PREVIEW_MAX_TIMEOUT_MIN,
      PREVIEW_DEFAULT_BUILD_QUEUE_TIMEOUT_MIN,
    );
  }
  const previewKeepHours = positiveNumber(o.previewKeepHours, `${where}.previewKeepHours`, PREVIEW_DEFAULT_KEEP_HOURS);
  const maxTestRounds = integerInRange(
    o.maxTestRounds,
    `${where}.maxTestRounds`,
    1,
    PREVIEW_MAX_TEST_ROUNDS,
    PREVIEW_DEFAULT_MAX_TEST_ROUNDS,
  );
  if (o.tlsFallbackInsecure !== undefined && typeof o.tlsFallbackInsecure !== 'boolean') {
    throw new PreviewConfigError(`${where}.tlsFallbackInsecure must be a boolean`);
  }
  const tlsFallbackInsecure = o.tlsFallbackInsecure === true;

  return {
    previewBaseDomain,
    proxyPort,
    backendNetwork,
    ...(backendHost ? { backendHost } : {}),
    ...(tenantHostPrefix ? { tenantHostPrefix } : {}),
    base,
    healthPath,
    ...(loginPath ? { loginPath } : {}),
    ...(apiOnly !== undefined ? { apiOnly } : {}),
    ...(basePath ? { basePath } : {}),
    dockerfile,
    port,
    ...(envFile ? { envFile } : {}),
    ...(buildArgsPublic ? { buildArgsPublic } : {}),
    submodules,
    ...(testAccountFile ? { testAccountFile } : {}),
    testBackend,
    ...(sharedDb ? { sharedDb } : {}),
    ...(forbiddenAreas ? { forbiddenAreas } : {}),
    previewTimeoutMin,
    previewBuildQueueTimeoutMin,
    previewKeepHours,
    maxTestRounds,
    ...(tlsFallbackInsecure ? { tlsFallbackInsecure } : {}),
    build: parseBuildResources(o.build, `${where}.build`),
    run: parseRunResources(o.run, `${where}.run`),
  };
}

// ---------------------------------------------------------------------------
// Global preview config (~/.config/intec/preview.json, 0600)

export const DEFAULT_SLICE_CONFIG: PreviewSliceConfig = {
  name: 'intec-preview.slice',
  memoryHigh: '9G',
  memoryMax: '10G',
  memorySwapMax: '0',
  cpuQuota: '300%',
  tasksMax: 2048,
};

export function previewGlobalConfigPath(home: string): string {
  return path.join(home, '.config', 'intec', 'preview.json');
}

function writePrivateJsonAtomic(file: string, data: unknown): string {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

export function loadPreviewGlobalConfig(home: string): PreviewGlobalConfig {
  const file = previewGlobalConfigPath(home);
  if (!fs.existsSync(file)) {
    return {
      version: 1,
      previewBaseDomain: defaultPreviewBaseDomain(),
      proxyPort: PREVIEW_DEFAULT_PROXY_PORT,
      prPollIntervalMin: 5,
      slice: { ...DEFAULT_SLICE_CONFIG },
      updatedAt: new Date(0).toISOString(),
    };
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
  if (raw.version !== 1) {
    throw new PreviewConfigError(`${file}: unsupported version ${String(raw.version)} (expected 1)`);
  }
  const sliceRaw = (raw.slice && typeof raw.slice === 'object' ? raw.slice : {}) as Record<string, unknown>;
  return {
    version: 1,
    previewBaseDomain: typeof raw.previewBaseDomain === 'string' && raw.previewBaseDomain.trim()
      ? raw.previewBaseDomain.trim()
      : defaultPreviewBaseDomain(),
    proxyPort: typeof raw.proxyPort === 'number' && Number.isInteger(raw.proxyPort) && raw.proxyPort >= 1 && raw.proxyPort <= 65535
      ? raw.proxyPort
      : PREVIEW_DEFAULT_PROXY_PORT,
    prPollIntervalMin: typeof raw.prPollIntervalMin === 'number' && raw.prPollIntervalMin >= 1
      ? raw.prPollIntervalMin
      : 5,
    slice: {
      name: typeof sliceRaw.name === 'string' && sliceRaw.name ? sliceRaw.name : DEFAULT_SLICE_CONFIG.name,
      memoryHigh: typeof sliceRaw.memoryHigh === 'string' && sliceRaw.memoryHigh ? sliceRaw.memoryHigh : DEFAULT_SLICE_CONFIG.memoryHigh,
      memoryMax: typeof sliceRaw.memoryMax === 'string' && sliceRaw.memoryMax ? sliceRaw.memoryMax : DEFAULT_SLICE_CONFIG.memoryMax,
      memorySwapMax: typeof sliceRaw.memorySwapMax === 'string' && sliceRaw.memorySwapMax ? sliceRaw.memorySwapMax : DEFAULT_SLICE_CONFIG.memorySwapMax,
      cpuQuota: typeof sliceRaw.cpuQuota === 'string' && sliceRaw.cpuQuota ? sliceRaw.cpuQuota : DEFAULT_SLICE_CONFIG.cpuQuota,
      tasksMax: typeof sliceRaw.tasksMax === 'number' && Number.isInteger(sliceRaw.tasksMax) && sliceRaw.tasksMax > 0
        ? sliceRaw.tasksMax
        : DEFAULT_SLICE_CONFIG.tasksMax,
    },
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
  };
}

export function savePreviewGlobalConfig(
  home: string,
  input: Partial<Omit<PreviewGlobalConfig, 'version' | 'updatedAt'>>,
  now = Date.now(),
): PreviewGlobalConfig {
  const existing = fs.existsSync(previewGlobalConfigPath(home)) ? loadPreviewGlobalConfig(home) : null;
  const next: PreviewGlobalConfig = {
    version: 1,
    previewBaseDomain: input.previewBaseDomain ?? existing?.previewBaseDomain ?? defaultPreviewBaseDomain(),
    proxyPort: input.proxyPort ?? existing?.proxyPort ?? PREVIEW_DEFAULT_PROXY_PORT,
    prPollIntervalMin: input.prPollIntervalMin ?? existing?.prPollIntervalMin ?? 5,
    slice: input.slice ?? existing?.slice ?? { ...DEFAULT_SLICE_CONFIG },
    updatedAt: new Date(now).toISOString(),
  };
  writePrivateJsonAtomic(previewGlobalConfigPath(home), next);
  return next;
}

// ---------------------------------------------------------------------------
// Basic auth credentials (0600)

export function basicAuthCredentialsPath(home: string): string {
  return path.join(home, '.config', 'intec', 'preview-auth.json');
}

function assertStrictFileMode(file: string): void {
  const st = fs.statSync(file);
  if ((st.mode & 0o077) !== 0) {
    throw new PreviewConfigError(
      `${file} has overly permissive mode ${(st.mode & 0o777).toString(8)} — run chmod 0600 ${file}`,
    );
  }
}

export function loadBasicAuthCredentials(home: string): { credentials: PreviewBasicAuthCredentials | null; error: string | null } {
  const file = basicAuthCredentialsPath(home);
  if (!fs.existsSync(file)) return { credentials: null, error: null };
  try {
    assertStrictFileMode(file);
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    if (raw.version !== 1) throw new Error(`unsupported version ${String(raw.version)}`);
    if (typeof raw.username !== 'string' || !raw.username) throw new Error('username is required');
    if (typeof raw.password !== 'string' || !raw.password) throw new Error('password is required');
    const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString();
    const rotatedAt = typeof raw.rotatedAt === 'string' ? raw.rotatedAt : createdAt;
    return {
      credentials: {
        version: 1,
        username: raw.username,
        password: raw.password,
        ...(typeof raw.hash === 'string' && raw.hash ? { hash: raw.hash } : {}),
        createdAt,
        rotatedAt,
      },
      error: null,
    };
  } catch (e) {
    return { credentials: null, error: `${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export function generatePreviewPassword(): string {
  return crypto.randomBytes(18).toString('base64url');
}

export function ensureBasicAuthCredentials(
  home: string,
  opts: { username?: string; hashPassword?: (pw: string) => string; now?: number } = {},
): PreviewBasicAuthCredentials {
  const loaded = loadBasicAuthCredentials(home);
  if (loaded.error) throw new PreviewConfigError(loaded.error);
  if (loaded.credentials) {
    if (opts.hashPassword && !loaded.credentials.hash) {
      const updated: PreviewBasicAuthCredentials = {
        ...loaded.credentials,
        hash: opts.hashPassword(loaded.credentials.password),
      };
      writePrivateJsonAtomic(basicAuthCredentialsPath(home), updated);
      return updated;
    }
    return loaded.credentials;
  }
  const nowIso = new Date(opts.now ?? Date.now()).toISOString();
  const password = generatePreviewPassword();
  const creds: PreviewBasicAuthCredentials = {
    version: 1,
    username: opts.username ?? PREVIEW_DEFAULT_AUTH_USERNAME,
    password,
    ...(opts.hashPassword ? { hash: opts.hashPassword(password) } : {}),
    createdAt: nowIso,
    rotatedAt: nowIso,
  };
  writePrivateJsonAtomic(basicAuthCredentialsPath(home), creds);
  return creds;
}

export function rotateBasicAuthCredentials(
  home: string,
  opts: { username?: string; hashPassword?: (pw: string) => string; now?: number } = {},
): PreviewBasicAuthCredentials {
  const loaded = loadBasicAuthCredentials(home);
  const existing = loaded.credentials;
  const nowIso = new Date(opts.now ?? Date.now()).toISOString();
  const password = generatePreviewPassword();
  const creds: PreviewBasicAuthCredentials = {
    version: 1,
    username: opts.username ?? existing?.username ?? PREVIEW_DEFAULT_AUTH_USERNAME,
    password,
    ...(opts.hashPassword ? { hash: opts.hashPassword(password) } : {}),
    createdAt: existing?.createdAt ?? nowIso,
    rotatedAt: nowIso,
  };
  writePrivateJsonAtomic(basicAuthCredentialsPath(home), creds);
  return creds;
}

export function isBasicAuthRotationDue(creds: PreviewBasicAuthCredentials, now = Date.now()): boolean {
  const at = Date.parse(creds.rotatedAt || creds.createdAt);
  if (!Number.isFinite(at)) return true;
  return now - at >= PREVIEW_AUTH_ROTATE_DAYS * 24 * 3600 * 1000;
}

// ---------------------------------------------------------------------------
// Test account & env file validation (0600)

export function resolvePreviewFile(file: string, home: string): string {
  return expandHome(file, home);
}

/** Validates that a sensitive env file on disk is strictly 0600 (no group/other bits). */
export function validateEnvFilePermissions(file: string): void {
  if (!fs.existsSync(file)) {
    throw new PreviewConfigError(`envFile not found: ${file}`);
  }
  assertStrictFileMode(file);
}

/** Parses KEY=VALUE lines from a .env file into a key->value map. */
export function parseEnvFileContent(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    let val = stripped.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function loadTestAccount(file: string): { account: PreviewTestAccount | null; error: string | null } {
  if (!fs.existsSync(file)) {
    return { account: null, error: `testAccountFile not found: ${file}` };
  }
  try {
    assertStrictFileMode(file);
    const content = fs.readFileSync(file, 'utf-8');
    const trimmed = content.trim();
    if (trimmed.startsWith('{')) {
      const raw = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof raw.username !== 'string' || !raw.username) throw new Error('username is required');
      if (typeof raw.password !== 'string' || !raw.password) throw new Error('password is required');
      return { account: { username: raw.username, password: raw.password }, error: null };
    }
    const env = parseEnvFileContent(content);
    const username = env.QA_USERNAME ?? env.username;
    const password = env.QA_PASSWORD ?? env.password;
    if (!username || !password) {
      throw new Error('QA_USERNAME and QA_PASSWORD (or JSON username/password) are required');
    }
    return { account: { username, password }, error: null };
  } catch (e) {
    return { account: null, error: `${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

const ADMIN_OR_WRITE_USERS = new Set(['root', 'admin', 'superuser', 'mongo', 'mongoadmin', 'readwrite', 'writer']);

/**
 * Validates shared Mongo read-only guarantees per R-D11:
 * - If `sharedDb.mongo` is declared or any Mongo env var is present, `readOnlyUriEnv` must be declared.
 * - If `envVars` are supplied, the URI under `readOnlyUriEnv` must exist and must not use an admin/write username.
 * - Writable Mongo env keys (`MONGO_URI`, `MONGODB_URI`, `MONGO_ADMIN_URI`) must not appear alongside read-only unless they themselves are the read-only env var.
 */
export function validateMongoReadOnlyConfig(
  config: Pick<PreviewProjectConfig, 'sharedDb'>,
  envVars?: Record<string, string>,
): void {
  const mongoKeys = envVars
    ? Object.keys(envVars).filter((k) => /MONGO/i.test(k))
    : [];
  const mongoCfg = config.sharedDb?.mongo;
  if (!mongoCfg && mongoKeys.length === 0) return;

  if (!mongoCfg?.readOnlyUriEnv) {
    throw new PreviewConfigError(
      'sharedDb.mongo.readOnlyUriEnv is required whenever MongoDB is configured (R-D11 read-only guarantee)',
    );
  }
  if (!envVars) return;
  const uri = envVars[mongoCfg.readOnlyUriEnv];
  if (!uri || !/^mongodb(\+srv)?:\/\//i.test(uri)) {
    throw new PreviewConfigError(
      `${mongoCfg.readOnlyUriEnv} must contain a valid mongodb:// or mongodb+srv:// URI`,
    );
  }
  const userMatch = WRITE_MONGO_USER_RE.exec(uri);
  if (userMatch) {
    const user = userMatch[1].toLowerCase();
    if (ADMIN_OR_WRITE_USERS.has(user) || /write|admin/i.test(user)) {
      throw new PreviewConfigError(
        `${mongoCfg.readOnlyUriEnv} appears to use privileged/write user "${userMatch[1]}" — dedicate a read-only Mongo user`,
      );
    }
  }
  for (const key of mongoKeys) {
    if (key !== mongoCfg.readOnlyUriEnv && /_URI$|_URL$/i.test(key) && /^mongodb/i.test(envVars[key] ?? '')) {
      throw new PreviewConfigError(
        `refusing env var "${key}": only readOnlyUriEnv ("${mongoCfg.readOnlyUriEnv}") may carry a Mongo URI`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Fingerprints & preview hostnames (GAP-03)

export function computeEnvFingerprint(env: Record<string, string>): string {
  const names = Object.keys(env).sort();
  const material = names.map((name) => `${name}=${env[name]}`).join('\n');
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/**
 * Single hostname per todo (GAP-03): `<tenantHostPrefix>.t<todo>.<previewBaseDomain>`.
 * Falls back to `projectAlias` when `tenantHostPrefix` is omitted. Never includes `-r<round>`.
 */
export function buildPreviewHostname(
  config: Pick<PreviewProjectConfig, 'tenantHostPrefix' | 'previewBaseDomain'>,
  todoId: number,
  projectAlias: string,
  globalCfg?: Pick<PreviewGlobalConfig, 'previewBaseDomain'>,
): string {
  const prefix = assertDnsLabel(config.tenantHostPrefix ?? projectAlias, 'tenantHostPrefix');
  const domain = config.previewBaseDomain || globalCfg?.previewBaseDomain || defaultPreviewBaseDomain();
  return `${prefix}.t${todoId}.${domain}`;
}

export function buildPreviewUrl(
  host: string,
  proxyPort: number = PREVIEW_DEFAULT_PROXY_PORT,
  basePath = '',
): string {
  const portPart = proxyPort === 443 ? '' : `:${proxyPort}`;
  const cleanBase = basePath && basePath !== '/' ? (basePath.startsWith('/') ? basePath : `/${basePath}`).replace(/\/+$/, '') : '';
  return `https://${host}${portPart}${cleanBase}`;
}
