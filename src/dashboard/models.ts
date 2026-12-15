import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** Model catalogue for the Settings combobox, read from the local pi CLI and cached. */

export interface ModelInfo {
  provider: string;
  id: string;
  /** Provider/id as `--model` expects. */
  ref: string;
  context: string;
  maxOut: string;
  thinking: boolean;
  images: boolean;
}

export interface ModelCache {
  fetchedAt: string;
  error: string | null;
  models: ModelInfo[];
}

export type ModelRun = (cmd: string, args: string[]) => string;

export function defaultModelRun(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
}

export function modelsCachePath(home: string): string {
  return path.join(home, '.local', 'state', 'intec', 'models.json');
}

function splitColumns(line: string): string[] {
  return line.split(/\s{2,}/).map((cell) => cell.trim()).filter(Boolean);
}

/** `pi --list-models` prints a padded table; the model column is the second one. */
export function parseModelList(output: string): ModelInfo[] {
  const lines = output.split('\n').filter((line) => line.trim() !== '');
  if (lines.length < 2) return [];
  const header = splitColumns(lines[0]);
  if (header[0] !== 'provider' || header[1] !== 'model') {
    throw new Error(`unexpected "pi --list-models" header: ${lines[0].trim()}`);
  }
  const models: ModelInfo[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitColumns(line);
    if (cells.length < 2) continue;
    const [provider, id] = cells;
    const flags = cells.slice(2);
    models.push({
      provider,
      id,
      ref: `${provider}/${id}`,
      context: flags[0] ?? '',
      maxOut: flags[1] ?? '',
      thinking: flags[2] === 'yes',
      images: flags[3] === 'yes',
    });
  }
  return models;
}

export function readModelCache(home: string): ModelCache | null {
  const file = modelsCachePath(home);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as ModelCache;
    if (!Array.isArray(raw.models)) return null;
    return raw;
  } catch {
    return null;
  }
}

export function writeModelCache(home: string, cache: ModelCache): void {
  const file = modelsCachePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export interface LoadModelsOptions {
  home: string;
  /** pi's config directory; `PI_CODING_AGENT_DIR` or `<home>/.pi/agent` by default. */
  agentDir?: string;
  /** Environment pi inherits from this process; tests inject one. */
  env?: NodeJS.ProcessEnv;
  /** `pi` by default; tests inject a fake. */
  command?: string;
  run?: ModelRun;
  /** Ignore the cache and ask the CLI again. */
  refresh?: boolean;
  /** Serve a stale cache this many milliseconds instead of re-running the CLI. */
  ttlMs?: number;
  now?: () => number;
}

export const MODEL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** pi config files that decide which providers `pi --list-models` prints. */
const PI_CONFIG_FILES = ['models.json', 'auth.json', 'settings.json'];

export function piAgentDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
}

/** True when a pi config file was written after the cache was fetched, so the cached list may miss providers. */
export function piConfigChangedSince(agentDir: string, fetchedAt: string): boolean {
  const fetched = Date.parse(fetchedAt);
  if (!Number.isFinite(fetched)) return true;
  return PI_CONFIG_FILES.some((name) => {
    try {
      return fs.statSync(path.join(agentDir, name)).mtimeMs > fetched;
    } catch {
      return false;
    }
  });
}

export interface MissingKeyProvider {
  provider: string;
  variable: string;
}

/**
 * Custom providers in pi's models.json whose `apiKey` names an environment variable this process
 * lacks. pi drops such a provider from `--list-models` without an error, so the catalogue would
 * silently miss it. Only the variable name is read, never a key value.
 */
export function findMissingKeyProviders(
  agentDir: string,
  env: NodeJS.ProcessEnv,
  listedProviders: Set<string>,
): MissingKeyProvider[] {
  let providers: Record<string, { apiKey?: unknown }>;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf-8')) as {
      providers?: Record<string, { apiKey?: unknown }>;
    };
    providers = raw.providers && typeof raw.providers === 'object' ? raw.providers : {};
  } catch {
    return [];
  }
  const missing: MissingKeyProvider[] = [];
  for (const [provider, config] of Object.entries(providers)) {
    if (listedProviders.has(provider) || typeof config?.apiKey !== 'string') continue;
    const match = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(config.apiKey.trim());
    if (match && !env[match[1]]) missing.push({ provider, variable: match[1] });
  }
  return missing;
}

function missingKeyWarning(missing: MissingKeyProvider[]): string | null {
  if (missing.length === 0) return null;
  const list = missing.map((m) => `${m.provider} (cần ${m.variable})`).join(', ');
  return `pi bỏ qua provider thiếu API key trong môi trường của intec web: ${list}. `
    + 'Cấp biến đó cho tiến trình intec web (service systemd không đọc ~/.bashrc) rồi khởi động lại.';
}

/** Cache first, then the CLI; a failing CLI keeps the last good list and records the error. */
export function loadModels(options: LoadModelsOptions): ModelCache {
  const { home, refresh = false } = options;
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? MODEL_CACHE_TTL_MS;
  const env = options.env ?? process.env;
  const agentDir = options.agentDir ?? piAgentDir(home, env);
  const cached = readModelCache(home);
  if (!refresh && cached) {
    const age = now() - Date.parse(cached.fetchedAt);
    const fresh = Number.isFinite(age) && age >= 0 && age < ttl && cached.models.length > 0;
    if (fresh && !piConfigChangedSince(agentDir, cached.fetchedAt)) return cached;
  }
  const cmd = options.command ?? 'pi';
  const run = options.run ?? defaultModelRun;
  try {
    const models = parseModelList(run(cmd, ['--list-models']));
    const listed = new Set(models.map((m) => m.provider));
    const error = missingKeyWarning(findMissingKeyProviders(agentDir, env, listed));
    const fresh: ModelCache = { fetchedAt: new Date(now()).toISOString(), error, models };
    writeModelCache(home, fresh);
    return fresh;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const fallback: ModelCache = {
      fetchedAt: cached?.fetchedAt ?? new Date(0).toISOString(),
      error: `cannot read models with "${cmd} --list-models": ${error}`,
      models: cached?.models ?? [],
    };
    return fallback;
  }
}