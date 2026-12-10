import fs from 'node:fs';
import path from 'node:path';
import {
  ensureBasicAuthCredentials,
  loadBasicAuthCredentials,
  PREVIEW_DEFAULT_PROXY_PORT,
  rotateBasicAuthCredentials,
  type PreviewBasicAuthCredentials,
} from './preview-config.js';
import { realDockerPreviewRunner, type DockerPreviewRunner } from './docker-preview.js';

export const PROXY_CONTAINER_NAME = 'intec-preview-proxy';
export const PROXY_IMAGE = 'caddy:2-alpine';
export const PROXY_DATA_SUBDIR = 'preview-proxy';

export interface ProxyRouteEntry {
  todoId: number;
  host: string;
  upstream: string;
  imageDigest: string;
}

export interface ProxyRouteRegistry {
  version: 1;
  proxyPort: number;
  routes: ProxyRouteEntry[];
}

export function proxyDir(home: string): string {
  return path.join(home, '.config', 'intec', PROXY_DATA_SUBDIR);
}

export function proxyRoutesPath(home: string): string {
  return path.join(proxyDir(home), 'routes.json');
}

export function proxyCaddyfilePath(home: string): string {
  return path.join(proxyDir(home), 'caddy', 'Caddyfile');
}

export function proxyCaCertPath(home: string): string {
  return path.join(proxyDir(home), 'caddy-root.crt');
}

export function loadProxyRoutes(home: string, defaultPort = PREVIEW_DEFAULT_PROXY_PORT): ProxyRouteRegistry {
  const file = proxyRoutesPath(home);
  if (!fs.existsSync(file)) {
    return { version: 1, proxyPort: defaultPort, routes: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<ProxyRouteRegistry>;
    const routes = Array.isArray(parsed.routes)
      ? parsed.routes.filter((r): r is ProxyRouteEntry => Boolean(
        r && typeof r === 'object' && typeof r.todoId === 'number' && typeof r.host === 'string' && typeof r.upstream === 'string',
      ))
      : [];
    return {
      version: 1,
      proxyPort: typeof parsed.proxyPort === 'number' ? parsed.proxyPort : defaultPort,
      routes,
    };
  } catch {
    return { version: 1, proxyPort: defaultPort, routes: [] };
  }
}

function saveProxyRoutes(home: string, registry: ProxyRouteRegistry): string {
  const file = proxyRoutesPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

/**
 * Generates a Caddyfile with:
 * - Single shared basic_auth credentials (hashed; never plaintext in config)
 * - Access log omitting Authorization header (R-PV-04)
 * - X-Forwarded-Host / X-Forwarded-Proto preservation (R-D14)
 * - header_down x-intec-image-digest "<digest>" (GAP-15, R-V25)
 * - Host isolation & 404 for unknown hosts (R-D13)
 */
export function renderCaddyfile(opts: {
  proxyPort: number;
  routes: readonly ProxyRouteEntry[];
  auth: { username: string; passwordHash: string };
}): string {
  const lines: string[] = [
    '{',
    `  https_port ${opts.proxyPort}`,
    '  auto_https disable_redirects',
    '}',
    '',
  ];

  for (const route of opts.routes) {
    const site = `https://${route.host}:${opts.proxyPort}`;
    lines.push(`${site} {`);
    lines.push('  tls internal');
    lines.push('  log {');
    lines.push('    output stdout');
    lines.push('    format filter {');
    lines.push('      wrap json');
    lines.push('      fields {');
    lines.push('        request>headers>Authorization delete');
    lines.push('        request>headers>Cookie delete');
    lines.push('      }');
    lines.push('    }');
    lines.push('  }');
    lines.push('  basic_auth {');
    lines.push(`    ${opts.auth.username} ${opts.auth.passwordHash}`);
    lines.push('  }');
    lines.push(`  reverse_proxy ${route.upstream} {`);
    lines.push('    header_up X-Forwarded-Host {http.request.host}');
    lines.push('    header_up X-Forwarded-Proto https');
    lines.push(`    header_down x-intec-image-digest "${route.imageDigest}"`);
    lines.push('  }');
    lines.push('}');
    lines.push('');
  }

  // Catch-all for unknown hosts: return 404 (isolated from configured routes).
  lines.push(`https://:${opts.proxyPort} {`);
  lines.push('  tls internal');
  lines.push('  respond "preview not found" 404');
  lines.push('}');
  lines.push('');

  return lines.join('\n');
}

export function hashPasswordWithCaddy(
  password: string,
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): string {
  // Pass plaintext via stdin or avoid putting password on host process list if possible;
  // caddy hash-password accepts --plaintext or stdin when interactive; using container stdin:
  const res = runner.exec('docker', ['run', '--rm', '-i', PROXY_IMAGE, 'caddy', 'hash-password', '--plaintext', password]);
  if (res.ok && res.stdout.trim()) {
    return res.stdout.trim().split(/\r?\n/)[0].trim();
  }
  throw new Error(`caddy hash-password failed: ${res.stderr.trim() || 'unknown'}`);
}

export function ensureProxyCredentialsWithHash(
  home: string,
  runner: DockerPreviewRunner = realDockerPreviewRunner,
  hashPassword?: (pw: string) => string,
): PreviewBasicAuthCredentials & { hash: string } {
  const hasher = hashPassword ?? ((pw) => hashPasswordWithCaddy(pw, runner));
  const creds = ensureBasicAuthCredentials(home, { hashPassword: hasher });
  const hash = creds.hash ?? hasher(creds.password);
  return { ...creds, hash };
}

export function writeProxyCaddyfile(
  home: string,
  registry: ProxyRouteRegistry,
  auth: { username: string; passwordHash: string },
): string {
  const caddyfile = renderCaddyfile({
    proxyPort: registry.proxyPort,
    routes: registry.routes,
    auth,
  });
  const file = proxyCaddyfilePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, caddyfile, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

export function ensureProxyContainer(opts: {
  home: string;
  proxyPort?: number;
  networks?: string[];
  runner?: DockerPreviewRunner;
  hashPassword?: (pw: string) => string;
}): { ok: true; containerName: string } | { ok: false; error: string } {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const port = opts.proxyPort ?? PREVIEW_DEFAULT_PROXY_PORT;
  const registry = loadProxyRoutes(opts.home, port);
  const auth = ensureProxyCredentialsWithHash(opts.home, runner, opts.hashPassword);
  const caddyfile = writeProxyCaddyfile(opts.home, registry, {
    username: auth.username,
    passwordHash: auth.hash,
  });

  const dataDir = path.join(proxyDir(opts.home), 'data');
  const configDir = path.join(proxyDir(opts.home), 'config');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const inspect = runner.exec('docker', ['inspect', '--format', '{{.State.Running}}', PROXY_CONTAINER_NAME]);
  if (inspect.ok && inspect.stdout.trim() === 'true') {
    for (const net of opts.networks ?? []) {
      if (net && net !== 'bridge') {
        runner.exec('docker', ['network', 'connect', net, PROXY_CONTAINER_NAME]);
      }
    }
    return { ok: true, containerName: PROXY_CONTAINER_NAME };
  }
  if (inspect.ok) {
    runner.exec('docker', ['rm', '-f', PROXY_CONTAINER_NAME]);
  }

  const runArgs = [
    'run',
    '--detach',
    '--restart',
    'unless-stopped',
    '--name',
    PROXY_CONTAINER_NAME,
    '-p',
    `${port}:${port}`,
    '-v',
    `${path.dirname(caddyfile)}:/etc/caddy:ro`,
    '-v',
    `${dataDir}:/data`,
    '-v',
    `${configDir}:/config`,
    PROXY_IMAGE,
  ];
  const started = runner.exec('docker', runArgs);
  if (!started.ok) {
    return { ok: false, error: `start ${PROXY_CONTAINER_NAME} failed: ${started.stderr.trim()}` };
  }
  for (const net of opts.networks ?? []) {
    if (net && net !== 'bridge') {
      runner.exec('docker', ['network', 'connect', net, PROXY_CONTAINER_NAME]);
    }
  }
  return { ok: true, containerName: PROXY_CONTAINER_NAME };
}

export function reloadProxyContainer(
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): { ok: boolean; error?: string } {
  const res = runner.exec('docker', [
    'exec',
    PROXY_CONTAINER_NAME,
    'caddy',
    'reload',
    '--config',
    '/etc/caddy/Caddyfile',
  ]);
  if (!res.ok) {
    return { ok: false, error: res.stderr.trim() || 'caddy reload failed' };
  }
  return { ok: true };
}

/**
 * Updates or inserts the single route for `todoId` (GAP-03 / R-PV-03: one route per todo, replaces previous upstream).
 */
export function upsertProxyRoute(opts: {
  home: string;
  route: ProxyRouteEntry;
  proxyPort?: number;
  network?: string;
  runner?: DockerPreviewRunner;
  hashPassword?: (pw: string) => string;
}): { ok: true; caddyfilePath: string } | { ok: false; error: string } {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const port = opts.proxyPort ?? PREVIEW_DEFAULT_PROXY_PORT;
  const registry = loadProxyRoutes(opts.home, port);
  registry.proxyPort = port;
  const idx = registry.routes.findIndex((r) => r.todoId === opts.route.todoId);
  if (idx >= 0) {
    registry.routes[idx] = opts.route;
  } else {
    registry.routes.push(opts.route);
  }
  saveProxyRoutes(opts.home, registry);

  const auth = ensureProxyCredentialsWithHash(opts.home, runner, opts.hashPassword);
  const caddyfilePath = writeProxyCaddyfile(opts.home, registry, {
    username: auth.username,
    passwordHash: auth.hash,
  });

  const ensured = ensureProxyContainer({
    home: opts.home,
    proxyPort: port,
    networks: opts.network ? [opts.network] : [],
    runner,
    hashPassword: opts.hashPassword,
  });
  if (!ensured.ok) return ensured;

  const reloaded = reloadProxyContainer(runner);
  if (!reloaded.ok) {
    return { ok: false, error: reloaded.error ?? 'caddy reload failed' };
  }
  return { ok: true, caddyfilePath };
}

export function removeProxyRoute(opts: {
  home: string;
  todoId: number;
  runner?: DockerPreviewRunner;
  hashPassword?: (pw: string) => string;
}): { ok: boolean; removed: boolean; error?: string } {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const registry = loadProxyRoutes(opts.home);
  const before = registry.routes.length;
  registry.routes = registry.routes.filter((r) => r.todoId !== opts.todoId);
  const removed = registry.routes.length !== before;
  if (!removed) return { ok: true, removed: false };

  saveProxyRoutes(opts.home, registry);
  const loaded = loadBasicAuthCredentials(opts.home);
  if (loaded.credentials) {
    const auth = loaded.credentials.hash
      ? { username: loaded.credentials.username, passwordHash: loaded.credentials.hash }
      : ensureProxyCredentialsWithHash(opts.home, runner, opts.hashPassword);
    writeProxyCaddyfile(opts.home, registry, {
      username: auth.username,
      passwordHash: 'hash' in auth ? auth.hash : auth.passwordHash,
    });
    const inspect = runner.exec('docker', ['inspect', '--format', '{{.State.Running}}', PROXY_CONTAINER_NAME]);
    if (inspect.ok && inspect.stdout.trim() === 'true') {
      const reloaded = reloadProxyContainer(runner);
      if (!reloaded.ok) return { ok: false, removed: true, error: reloaded.error };
    }
  }
  return { ok: true, removed: true };
}

export function rotateProxyBasicAuth(opts: {
  home: string;
  username?: string;
  runner?: DockerPreviewRunner;
  hashPassword?: (pw: string) => string;
  now?: number;
}): { ok: true; credentials: PreviewBasicAuthCredentials } | { ok: false; error: string } {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const hasher = opts.hashPassword ?? ((pw) => hashPasswordWithCaddy(pw, runner));
  const credentials = rotateBasicAuthCredentials(opts.home, {
    username: opts.username,
    hashPassword: hasher,
    now: opts.now,
  });
  const registry = loadProxyRoutes(opts.home);
  writeProxyCaddyfile(opts.home, registry, {
    username: credentials.username,
    passwordHash: credentials.hash ?? hasher(credentials.password),
  });
  const inspect = runner.exec('docker', ['inspect', '--format', '{{.State.Running}}', PROXY_CONTAINER_NAME]);
  if (inspect.ok && inspect.stdout.trim() === 'true') {
    const reloaded = reloadProxyContainer(runner);
    if (!reloaded.ok) return { ok: false, error: reloaded.error ?? 'caddy reload failed' };
  }
  return { ok: true, credentials };
}

export function checkProxyHealth(
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): { ok: boolean; running: boolean; error?: string } {
  const inspect = runner.exec('docker', ['inspect', '--format', '{{.State.Running}}', PROXY_CONTAINER_NAME]);
  if (!inspect.ok) {
    return { ok: false, running: false, error: `proxy container ${PROXY_CONTAINER_NAME} not found` };
  }
  const running = inspect.stdout.trim() === 'true';
  if (!running) {
    return { ok: false, running: false, error: `proxy container ${PROXY_CONTAINER_NAME} is not running` };
  }
  return { ok: true, running: true };
}

export function exportProxyCaCert(
  home: string,
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): { ok: true; certPath: string } | { ok: false; error: string } {
  const dest = proxyCaCertPath(home);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const res = runner.exec('docker', [
    'cp',
    `${PROXY_CONTAINER_NAME}:/data/caddy/pki/authorities/local/root.crt`,
    dest,
  ]);
  if (!res.ok) {
    return { ok: false, error: res.stderr.trim() || 'failed to export Caddy internal root CA' };
  }
  return { ok: true, certPath: dest };
}

/** Verifies response header x-intec-image-digest against expected container digest (AC-39). */
export function verifyProxyDigestHeader(
  actualHeader: string | null | undefined,
  expectedDigest: string,
): { ok: true } | { ok: false; status: 409; verdict: 'inconclusive'; reason: string } {
  if (!actualHeader || actualHeader.trim() !== expectedDigest) {
    return {
      ok: false,
      status: 409,
      verdict: 'inconclusive',
      reason: `x-intec-image-digest mismatch: got "${actualHeader ?? ''}", expected "${expectedDigest}"`,
    };
  }
  return { ok: true };
}
