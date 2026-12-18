import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyPreviewOnboarding,
  planPreviewOnboarding,
  renderPreviewPlan,
  scanForSecrets,
} from '../src/onboarding.js';

let home: string;
let repoDir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-onboarding-'));
  repoDir = path.join(home, 'repos', 'sample-web');
  fs.mkdirSync(repoDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function writeWebAppRepo(opts: { withMongo?: boolean; withSubmodule?: boolean; withLint?: boolean } = {}): void {
  const deps: Record<string, string> = { next: '15.0.0', react: '19.0.0' };
  if (opts.withMongo) deps.mongoose = '^8.0.0';
  const scripts: Record<string, string> = { build: 'next build' };
  if (opts.withLint) {
    scripts.lint = 'eslint .';
    scripts.typecheck = 'tsc --noEmit';
  }
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'sample-web', dependencies: deps, scripts }));
  fs.writeFileSync(path.join(repoDir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 4700\n');
  fs.writeFileSync(path.join(repoDir, 'next.config.ts'), 'export default { basePath: "/demo" };\n');
  fs.writeFileSync(path.join(repoDir, 'middleware.ts'), 'export function middleware(req) { const tenant = req.headers.get("host").split(".")[0]; }\n');
  fs.writeFileSync(
    path.join(repoDir, '.env.example'),
    [
      'GRPC_HOST=demo-be:50051',
      ...(opts.withMongo ? ['MONGO_URI=mongodb://example/demo'] : []),
    ].join('\n'),
  );
  if (opts.withSubmodule) {
    fs.writeFileSync(
      path.join(repoDir, '.gitmodules'),
      '[submodule "proto"]\n\tpath = proto\n\turl = git@github.com:org/proto.git\n',
    );
  }
}

describe('onboarding planner (AC-48)', () => {
  it('AC-48: prints complete dry-run plan with port, env, submodule, test DB, test account, network, and systemd slice unit without sudo or writing files', () => {
    writeWebAppRepo({ withSubmodule: true, withLint: true });
    const sliceMissingPath = path.join(home, 'nonexistent-slice', 'memory.current');

    const plan = planPreviewOnboarding(repoDir, {
      home,
      tenantHostPrefix: 'demotest',
      previewDomain: '192.168.1.10.sslip.io',
      backendNetwork: 'demo_application_default',
      sliceCgroupPath: sliceMissingPath,
    });

    expect(plan.decision).toBe('ok');
    expect(plan.facts.port).toBe(4700);
    expect(plan.facts.basePath).toBe('/demo');
    expect(plan.facts.healthPath).toBe('/demo');
    expect(plan.facts.multiTenantByHost).toBe(true);
    expect(plan.facts.submodules).toEqual([{ name: 'proto', path: 'proto' }]);
    expect(plan.facts.lintScripts.scripts).toEqual(['lint', 'typecheck']);
    expect(plan.slice.status).toBe('none');
    expect(plan.preview.submodules).toBe('archive');
    expect(plan.preview.backendNetwork).toBe('demo_application_default');

    const rendered = renderPreviewPlan(plan);
    expect(rendered).toContain('port 4700');
    expect(rendered).toContain('lint scripts: lint, typecheck');
    expect(rendered).toContain('MemoryMax=10G');
    expect(rendered).toContain('intec-preview.slice');
    expect(rendered).toContain('GRPC_HOST');

    // Refuses writing projects.yaml without explicit confirmation
    let wrote = false;
    const unconfirmed = applyPreviewOnboarding(plan, () => { wrote = true; }, { confirm: false });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.wroteRegistry).toBe(false);
    expect(wrote).toBe(false);
    expect(fs.existsSync(path.join(home, '.config', 'intec', 'projects.yaml'))).toBe(false);

    // Writes only when confirm: true
    const confirmed = applyPreviewOnboarding(plan, () => { wrote = true; }, { confirm: true });
    expect(confirmed).toEqual({ ok: true, error: null, wroteRegistry: true });
    expect(wrote).toBe(true);
  });

  it('AC-48: refuses missing Mongo read-only credential, writable Mongo user, untyped verify AC, and API-only repo missing /healthz', () => {
    // Missing Mongo RO env var
    writeWebAppRepo({ withMongo: true });
    const noMongoRo = planPreviewOnboarding(repoDir, { home });
    expect(noMongoRo.decision).toBe('refuse');
    expect(noMongoRo.refusal).toMatch(/read-only/i);

    // Writable admin Mongo user in envFile refused
    const envFile = path.join(home, 'ro.env');
    fs.writeFileSync(envFile, 'MONGO_RO_URI=mongodb+srv://admin:pw@cluster.example/demo\n', { mode: 0o600 });
    const adminMongo = planPreviewOnboarding(repoDir, {
      home,
      mongoReadOnlyUriEnv: 'MONGO_RO_URI',
      envFile,
    });
    expect(adminMongo.decision).toBe('refuse');
    expect(adminMongo.refusal).toMatch(/read-only|admin/i);

    // Untyped AC in brief refused
    writeWebAppRepo();
    const badBrief = planPreviewOnboarding(repoDir, {
      home,
      brief: '```yaml verify\nverify:\n  - id: AC-1\n    type: custom\n```',
    });
    expect(badBrief.decision).toBe('refuse');
    expect(badBrief.refusal).toMatch(/type: api \| ui/);

    // API-only repo missing /healthz refused; accepted once /healthz exists
    const apiRepo = path.join(home, 'repos', 'api-only');
    fs.mkdirSync(path.join(apiRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(apiRepo, 'package.json'), JSON.stringify({ name: 'api-only', dependencies: { fastify: '5.0.0' } }));
    fs.writeFileSync(path.join(apiRepo, 'src', 'index.ts'), 'app.get("/users", () => ({ ok: true }));\n');
    const missingHz = planPreviewOnboarding(apiRepo, { home });
    expect(missingHz.facts.apiOnly).toBe(true);
    expect(missingHz.facts.hasHealthz).toBe(false);
    expect(missingHz.decision).toBe('refuse');
    expect(missingHz.refusal).toMatch(/\/healthz/);

    fs.writeFileSync(path.join(apiRepo, 'src', 'health.ts'), 'app.get("/healthz", () => ({ commit: "a", imageDigest: "b", builtAt: "c" }));\n');
    const withHz = planPreviewOnboarding(apiRepo, { home });
    expect(withHz.facts.hasHealthz).toBe(true);
    expect(withHz.decision).toBe('ok');
  });

  it('AC-48: scanForSecrets flags .env and leaked tokens as warnings without copying them into preview config', () => {
    writeWebAppRepo();
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=123\n');
    fs.writeFileSync(path.join(repoDir, 'config.ts'), 'const key = "sk_live_1234567890abcdef";\n');

    const warnings = scanForSecrets(repoDir);
    expect(warnings.some((w) => w.kind === 'environment-file')).toBe(true);
    expect(warnings.some((w) => w.kind === 'stripe-live-key')).toBe(true);

    const plan = planPreviewOnboarding(repoDir, { home });
    expect(JSON.stringify(plan.preview)).not.toContain('sk_live_1234567890abcdef');
  });
});
