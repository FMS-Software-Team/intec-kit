import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  PREVIEW_BUILDER_NAME,
  applyPreviewReap,
  buildPreviewImage,
  builderContainerName,
  createArchiveContext,
  inspectPreviewContainer,
  planPreviewReap,
  realDockerPreviewRunner,
  rmPreviewContainer,
  rmPreviewImage,
  runPreviewContainer,
  type DockerPreviewRunner,
} from '../src/docker-preview.js';
import {
  basicAuthCredentialsPath,
  buildPreviewHostname,
  parsePreviewConfig,
} from '../src/preview-config.js';
import {
  PROXY_CONTAINER_NAME,
  checkProxyHealth,
  exportProxyCaCert,
  loadProxyRoutes,
  proxyCaddyfilePath,
  removeProxyRoute,
  renderCaddyfile,
  rotateProxyBasicAuth,
  upsertProxyRoute,
  verifyProxyDigestHeader,
} from '../src/preview-proxy.js';
import { listStackContainers } from '../src/verify.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-preview-proxy-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('preview-proxy unit tests (AC-13, AC-14, AC-15, AC-16, AC-39)', () => {
  it('AC-13, AC-14, AC-15, AC-16: renders Caddyfile with single route, digest header, forwarded headers, basic_auth, and redacted auth logs', () => {
    const caddyfile = renderCaddyfile({
      proxyPort: 9543,
      routes: [
        {
          todoId: 116,
          host: 'demo.t116.10.0.0.5.sslip.io',
          upstream: 'intec-preview-demo-web-t116-r2:3000',
          imageDigest: 'sha256:abc123',
        },
      ],
      auth: {
        username: 'intec-preview',
        passwordHash: '$2a$14$hashedvalue',
      },
    });

    expect(caddyfile).toContain('https_port 9543');
    expect(caddyfile).toContain('https://demo.t116.10.0.0.5.sslip.io:9543');
    expect(caddyfile).toContain('tls internal');
    expect(caddyfile).toContain('request>headers>Authorization delete');
    expect(caddyfile).toContain('request>headers>Cookie delete');
    expect(caddyfile).toContain('intec-preview $2a$14$hashedvalue');
    expect(caddyfile).toContain('reverse_proxy intec-preview-demo-web-t116-r2:3000');
    expect(caddyfile).toContain('header_up X-Forwarded-Host {http.request.host}');
    expect(caddyfile).toContain('header_up X-Forwarded-Proto https');
    expect(caddyfile).toContain('header_down x-intec-image-digest "sha256:abc123"');
    expect(caddyfile).toContain('respond "preview not found" 404');
    // Plaintext password must never be rendered
    expect(caddyfile).not.toContain('plaintext');
  });

  it('AC-14 & AC-17(b): upsertProxyRoute replaces upstream for same todoId (single route) and rotateProxyBasicAuth reloads Caddy', () => {
    const calls: string[][] = [];
    let running = false;
    const runner: DockerPreviewRunner = {
      exec(_cmd, args) {
        calls.push(args);
        if (args[0] === 'inspect') {
          return running
            ? { ok: true, code: 0, stdout: 'true\n', stderr: '' }
            : { ok: false, code: 1, stdout: '', stderr: 'no such container' };
        }
        if (args[0] === 'run' && args.includes(PROXY_CONTAINER_NAME)) {
          running = true;
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };

    const up1 = upsertProxyRoute({
      home,
      proxyPort: 9543,
      network: 'demo_application_default',
      route: {
        todoId: 116,
        host: 'demo.t116.10.0.0.5.sslip.io',
        upstream: 'intec-preview-demo-t116-r1:3000',
        imageDigest: 'sha256:round1',
      },
      runner,
      hashPassword: (pw) => `bcrypt:${pw}`,
    });
    expect(up1.ok).toBe(true);
    expect(fs.statSync(basicAuthCredentialsPath(home)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(proxyCaddyfilePath(home)).mode & 0o777).toBe(0o600);

    // Round 2 updates same route in place (no duplicate site blocks)
    const up2 = upsertProxyRoute({
      home,
      proxyPort: 9543,
      network: 'demo_application_default',
      route: {
        todoId: 116,
        host: 'demo.t116.10.0.0.5.sslip.io',
        upstream: 'intec-preview-demo-t116-r2:3000',
        imageDigest: 'sha256:round2',
      },
      runner,
      hashPassword: (pw) => `bcrypt:${pw}`,
    });
    expect(up2.ok).toBe(true);

    const reg = loadProxyRoutes(home, 9543);
    expect(reg.routes).toHaveLength(1);
    expect(reg.routes[0].upstream).toBe('intec-preview-demo-t116-r2:3000');

    const caddyText = fs.readFileSync(proxyCaddyfilePath(home), 'utf-8');
    expect(caddyText.match(/demo\.t116\.10\.0\.0\.5\.sslip\.io/g)).toHaveLength(1);
    expect(caddyText).toContain('header_down x-intec-image-digest "sha256:round2"');

    // Rotate basic auth updates Caddyfile & triggers caddy reload
    calls.length = 0;
    const rotated = rotateProxyBasicAuth({
      home,
      runner,
      hashPassword: (pw) => `bcrypt-rot:${pw}`,
    });
    expect(rotated.ok).toBe(true);
    if (rotated.ok) {
      expect(fs.readFileSync(proxyCaddyfilePath(home), 'utf-8')).toContain(`bcrypt-rot:${rotated.credentials.password}`);
    }
    expect(calls).toContainEqual(['exec', PROXY_CONTAINER_NAME, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile']);
    expect(checkProxyHealth(runner)).toEqual({ ok: true, running: true });

    const rmRes = removeProxyRoute({ home, todoId: 116, runner });
    expect(rmRes).toEqual({ ok: true, removed: true });
    expect(loadProxyRoutes(home, 9543).routes).toHaveLength(0);
  });

  it('AC-39: verifyProxyDigestHeader detects missing or mismatched x-intec-image-digest as 409 inconclusive', () => {
    expect(verifyProxyDigestHeader('sha256:abc', 'sha256:abc')).toEqual({ ok: true });
    expect(verifyProxyDigestHeader('sha256:other', 'sha256:abc')).toMatchObject({
      ok: false,
      status: 409,
      verdict: 'inconclusive',
    });
    expect(verifyProxyDigestHeader(null, 'sha256:abc')).toMatchObject({
      ok: false,
      status: 409,
      verdict: 'inconclusive',
    });
  });
});

// ---------------------------------------------------------------------------
// Real Docker + Caddy Fixture Integration Suite (gated by INTEC_DOCKER_TESTS=1 on Linux)

const RUN_DOCKER_INTEGRATION = process.env.INTEC_DOCKER_TESTS === '1' && process.platform === 'linux';

function pickFreePort(preferred: number): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => {
      const srv2 = net.createServer();
      srv2.listen(0, '127.0.0.1', () => {
        const addr = srv2.address() as net.AddressInfo;
        srv2.close(() => resolve(addr.port));
      });
    });
    srv.listen(preferred, '127.0.0.1', () => {
      srv.close(() => resolve(preferred));
    });
  });
}

function createEphemeralRunner(proxyName: string, builderName: string): DockerPreviewRunner {
  const realBuilderContainer = builderContainerName(PREVIEW_BUILDER_NAME);
  const ephemeralBuilderContainer = builderContainerName(builderName);
  const mapArg = (arg: string): string => {
    if (arg === PROXY_CONTAINER_NAME) return proxyName;
    if (arg.startsWith(`${PROXY_CONTAINER_NAME}:`)) {
      return `${proxyName}:${arg.slice(PROXY_CONTAINER_NAME.length + 1)}`;
    }
    if (arg === PREVIEW_BUILDER_NAME) return builderName;
    if (arg === realBuilderContainer) return ephemeralBuilderContainer;
    return arg;
  };
  return {
    exec(cmd, args, opts) {
      return realDockerPreviewRunner.exec(cmd, args.map(mapArg), opts);
    },
    spawnBuild: realDockerPreviewRunner.spawnBuild
      ? (cmd, args, opts) => realDockerPreviewRunner.spawnBuild!(cmd, args.map(mapArg), opts)
      : undefined,
  };
}

function httpsGet(opts: {
  port: number;
  hostHeader: string;
  servername: string;
  reqPath: string;
  ca: string;
  basicAuth?: { username: string; password: string };
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: `${opts.hostHeader}:${opts.port}`,
    };
    if (opts.basicAuth) {
      const token = Buffer.from(`${opts.basicAuth.username}:${opts.basicAuth.password}`).toString('base64');
      headers.Authorization = `Basic ${token}`;
    }
    const req = https.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        path: opts.reqPath,
        method: 'GET',
        servername: opts.servername,
        ca: opts.ca,
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function waitFor<T>(fn: () => Promise<T | null> | T | null, timeoutMs = 20_000, intervalMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val !== null) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms${lastErr ? `: ${String(lastErr)}` : ''}`);
}

describe.skipIf(!RUN_DOCKER_INTEGRATION)('real Docker + Caddy fixture integration (AC-01..AC-18, AC-39)', () => {
  it('builds fixture image, runs hardened container behind Caddy TLS+BasicAuth, rotates password, probes security, and reaps cleanly', async () => {
    const suffix = `${process.pid}-${Date.now().toString(36)}`;
    const proxyName = `intec-preview-proxy-test-${suffix}`;
    const builderName = `intec-preview-builder-test-${suffix}`;
    const networkName = `intec-preview-test-net-${suffix}`;
    const runner = createEphemeralRunner(proxyName, builderName);
    const proxyPort = await pickFreePort(19543);
    const todoId = 9911;
    const round = 1;
    const alias = `fixture-${process.pid}`;

    const fixtureSrc = path.resolve(process.cwd(), 'tests', 'fixtures', 'preview-app');
    const repoDir = path.join(home, 'fixture-repo');
    fs.cpSync(fixtureSrc, repoDir, { recursive: true });

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv });
    execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init fixture'], { cwd: repoDir, env: gitEnv });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf-8' }).trim();

    const envFile = path.join(home, 'fixture.env');
    fs.writeFileSync(envFile, 'PORT=3000\nNEXT_PUBLIC_APP_NAME=fixture\n', { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);

    const cfg = parsePreviewConfig(
      {
        previewBaseDomain: '127.0.0.1.sslip.io',
        proxyPort,
        backendNetwork: networkName,
        tenantHostPrefix: 'fx',
        healthPath: '/healthz',
        apiOnly: true,
        port: 3000,
        envFile,
        buildArgsPublic: ['NEXT_PUBLIC_COMMIT_SHA', 'NEXT_PUBLIC_BUILT_AT'],
        testBackend: 'fixture-be',
        run: { cpu: 0.5, memoryGb: 0.5, pidsLimit: 128, nofile: 1024, user: '1000:1000', tmpfs: ['/tmp'] },
        build: { cpu: 1, memoryGb: 1 },
      },
      'sessions[0].preview',
    );

    const netRes = runner.exec('docker', ['network', 'create', networkName]);
    expect(netRes.ok, netRes.stderr).toBe(true);

    let builtTag: string | null = null;
    let appContainerName: string | null = null;

    try {
      const archive = createArchiveContext({ worktree: repoDir, headSha, runner });
      expect(archive.ok).toBe(true);
      if (!archive.ok) throw new Error(archive.reason);

      let buildRes: Awaited<ReturnType<typeof buildPreviewImage>>;
      try {
        buildRes = await buildPreviewImage({
          home,
          projectAlias: alias,
          todoId,
          round,
          headSha,
          contextDir: archive.contextDir,
          config: cfg,
          publicArgValues: {
            NEXT_PUBLIC_COMMIT_SHA: headSha,
            NEXT_PUBLIC_BUILT_AT: '2026-12-10T00:00:00.000Z',
          },
          runner,
        });
      } finally {
        archive.cleanup();
      }
      expect(buildRes.ok).toBe(true);
      if (!buildRes.ok) throw new Error(buildRes.reason);
      builtTag = buildRes.imageTag;

      const started = runPreviewContainer({
        home,
        projectAlias: alias,
        todoId,
        round,
        imageTag: buildRes.imageTag,
        imageDigest: buildRes.imageDigest,
        config: cfg,
        runner,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error(started.reason);
      appContainerName = started.containerName;

      // Verify container hardening + labels via real docker inspect
      const appInspect = inspectPreviewContainer(appContainerName, runner);
      expect(appInspect.exists).toBe(true);
      expect(appInspect.running).toBe(true);
      expect(appInspect.labels['intec.preview']).toBe('1');
      expect(appInspect.labels['intec.todo']).toBe(String(todoId));
      expect(appInspect.labels['intec.round']).toBe(String(round));
      expect(appInspect.labels['intec.image_digest']).toBe(buildRes.imageDigest);

      const rawInspectRes = runner.exec('docker', ['inspect', appContainerName]);
      expect(rawInspectRes.ok).toBe(true);
      const rawInspect = JSON.parse(rawInspectRes.stdout)[0] as {
        HostConfig: {
          Privileged: boolean;
          ReadonlyRootfs: boolean;
          CapDrop: string[];
          SecurityOpt: string[];
          CgroupParent: string;
          Binds: string[] | null;
          PortBindings: Record<string, unknown> | null;
        };
        NetworkSettings: { Ports: Record<string, unknown> };
      };
      expect(rawInspect.HostConfig.Privileged).toBe(false);
      expect(rawInspect.HostConfig.ReadonlyRootfs).toBe(true);
      expect(rawInspect.HostConfig.CapDrop).toContain('ALL');
      expect(rawInspect.HostConfig.SecurityOpt).toContain('no-new-privileges');
      expect(rawInspect.HostConfig.CgroupParent).toBe('intec-preview.slice');
      expect(rawInspect.HostConfig.Binds ?? []).toEqual([]);
      expect(Object.keys(rawInspect.HostConfig.PortBindings ?? {})).toEqual([]);
      expect(Object.values(rawInspect.NetworkSettings.Ports).every((v) => v === null)).toBe(true);

      // Env & read-only rootfs probe inside running container
      const envProbe = runner.exec('docker', ['exec', appContainerName, 'env']);
      expect(envProbe.ok).toBe(true);
      expect(envProbe.stdout).toContain('NEXT_PUBLIC_APP_NAME=fixture');
      expect(envProbe.stdout).not.toMatch(/MONGO|DATABASE_URL|SECRET|PASSWORD/);

      const writeProbe = runner.exec('docker', ['exec', appContainerName, 'sh', '-c', 'touch /should-fail']);
      expect(writeProbe.ok).toBe(false);

      // Start Caddy proxy route + TLS internal + Basic Auth
      const routeHost = buildPreviewHostname(cfg, todoId, alias);
      const routed = upsertProxyRoute({
        home,
        proxyPort,
        network: networkName,
        route: {
          todoId,
          host: routeHost,
          upstream: `${appContainerName}:3000`,
          imageDigest: buildRes.imageDigest,
        },
        runner,
      });
      expect(routed.ok).toBe(true);

      const certPath = await waitFor(() => {
        const exp = exportProxyCaCert(home, runner);
        if (!exp.ok) return null;
        const pem = fs.readFileSync(exp.certPath, 'utf-8');
        return pem.includes('BEGIN CERTIFICATE') ? pem : null;
      }, 20_000, 300);

      // Load generated 0600 basic auth credentials
      const authRaw = JSON.parse(fs.readFileSync(basicAuthCredentialsPath(home), 'utf-8')) as {
        username: string;
        password: string;
      };

      // 1) Unauthenticated request -> 401
      const unauth = await waitFor(async () => {
        const res = await httpsGet({
          port: proxyPort,
          hostHeader: routeHost,
          servername: routeHost,
          reqPath: '/healthz',
          ca: certPath,
        });
        return res.status > 0 ? res : null;
      }, 20_000, 300);
      expect(unauth.status).toBe(401);

      // 2) Authenticated request with Caddy CA -> 200, /healthz JSON + matching x-intec-image-digest
      const authedHealth = await waitFor(async () => {
        const res = await httpsGet({
          port: proxyPort,
          hostHeader: routeHost,
          servername: routeHost,
          reqPath: '/healthz',
          ca: certPath,
          basicAuth: authRaw,
        });
        return res.status === 502 ? null : res;
      }, 10_000, 250);
      if (authedHealth.status !== 200) {
        const pLogs = runner.exec('docker', ['logs', '--tail', '30', proxyName]);
        const aLogs = runner.exec('docker', ['logs', '--tail', '30', appContainerName]);
        throw new Error(`unexpected ${authedHealth.status}: proxy=${pLogs.stdout}${pLogs.stderr} app=${aLogs.stdout}${aLogs.stderr}`);
      }
      expect(authedHealth.status).toBe(200);
      const healthBody = JSON.parse(authedHealth.body) as { commit: string; imageDigest: string; builtAt: string };
      expect(healthBody.commit).toBe(headSha);
      expect(healthBody.builtAt).toBe('2026-12-10T00:00:00.000Z');

      const headerDigest = authedHealth.headers['x-intec-image-digest'];
      const digestStr = Array.isArray(headerDigest) ? headerDigest[0] : headerDigest;
      expect(verifyProxyDigestHeader(digestStr, appInspect.labels['intec.image_digest'])).toEqual({ ok: true });

      const authedUi = await httpsGet({
        port: proxyPort,
        hostHeader: routeHost,
        servername: routeHost,
        reqPath: '/',
        ca: certPath,
        basicAuth: authRaw,
      });
      expect(authedUi.status).toBe(200);
      expect(authedUi.body).toContain('Intec Preview Fixture');

      // 3) Rotate basic auth -> old password gets 401, new password gets 200
      const rotated = rotateProxyBasicAuth({ home, runner });
      expect(rotated.ok).toBe(true);
      if (!rotated.ok) throw new Error(rotated.error);
      expect(rotated.credentials.password).not.toBe(authRaw.password);

      const oldRejected = await waitFor(async () => {
        const res = await httpsGet({
          port: proxyPort,
          hostHeader: routeHost,
          servername: routeHost,
          reqPath: '/healthz',
          ca: certPath,
          basicAuth: authRaw,
        });
        return res.status === 401 ? res : null;
      }, 10_000, 200);
      expect(oldRejected.status).toBe(401);

      const newAccepted = await httpsGet({
        port: proxyPort,
        hostHeader: routeHost,
        servername: routeHost,
        reqPath: '/healthz',
        ca: certPath,
        basicAuth: rotated.credentials,
      });
      expect(newAccepted.status).toBe(200);

      // 4) Full reap cleanup removes app container cleanly
      removeProxyRoute({ home, todoId, runner });
      const listed = listStackContainers((args) => {
        const r = runner.exec('docker', args);
        return r.ok ? { ok: true, out: r.stdout } : { ok: false, out: r.stdout, error: r.stderr };
      });
      expect(listed.error).toBeNull();
      const reapPlan = planPreviewReap({
        containers: listed.containers,
        todoState: () => 'cancelled',
        targetTodoId: todoId,
      });
      expect(reapPlan.map((c) => c.container.name)).toEqual([appContainerName]);
      const reapOutcome = applyPreviewReap(reapPlan, runner);
      expect(reapOutcome.reaped).toEqual([appContainerName]);
      expect(inspectPreviewContainer(appContainerName, runner).exists).toBe(false);
    } finally {
      if (appContainerName) rmPreviewContainer(appContainerName, runner);
      runner.exec('docker', ['exec', proxyName, 'sh', '-c', 'rm -rf /data/* /config/*']);
      rmPreviewContainer(proxyName, runner);
      if (builtTag) rmPreviewImage(builtTag, runner);
      runner.exec('docker', ['buildx', 'rm', '-f', builderName]);
      runner.exec('docker', ['network', 'rm', networkName]);
    }
  }, 180_000);
});
