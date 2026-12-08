import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyOnboarding, planCoolifyOnboarding, previewTimeoutFromBuild, renderPlan, scanForSecrets,
  type ApplyDeps, type OnboardingPlan,
} from '../src/onboarding.js';

let root: string;

function write(rel: string, text: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A UI app with a base path, a private submodule, a shared tenant host and a committed secret. */
function webFixture(): void {
  write('package.json', JSON.stringify({
    name: 'tms-web',
    scripts: { build: 'next build' },
    dependencies: { next: '15.0.0', react: '19.0.0', 'next-auth': '5.0.0' },
  }, null, 2));
  write('Dockerfile', 'FROM node:20\nEXPOSE 3001\nCMD ["npm", "start"]\n');
  write('next.config.js', "module.exports = { basePath: '/tms' };\n");
  write('middleware.ts', "export function middleware(req) { return req.headers.get('host'); }\n");
  write('.env.example', 'DATABASE_URL=postgres://user:pass@db/app\nSTRIPE_SECRET_KEY=\nSMTP_HOST=\nNEXT_PUBLIC_API=\n');
  write('.gitmodules', '[submodule "shared-ui"]\n\tpath = packages/shared-ui\n\turl = git@example.test:private/shared-ui.git\n');
  write('prisma/migrations/20260101000000_init/migration.sql', 'create table x (id int);\n');
  write('src/config.ts', 'const key = "sk_live_FAKEFAKEFAKE1234";\n');
  write('.env', 'DATABASE_URL=postgres://real:secret@prod/app\n');
}

function apiFixture(): void {
  write('package.json', JSON.stringify({ name: 'tms-api', dependencies: { fastify: '5.0.0' } }));
  write('Dockerfile', 'FROM node:20\nEXPOSE 8080\n');
}

function composeFixture(): void {
  write('package.json', JSON.stringify({ name: 'shop', dependencies: { next: '15.0.0' } }));
  write('Dockerfile', 'FROM node:20\nEXPOSE 3000\n');
  write('docker-compose.yml', 'services:\n  web:\n    build: .\n  postgres:\n    image: postgres\n  redis:\n    image: redis\n');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-onboard-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function stable(plan: OnboardingPlan): OnboardingPlan {
  return JSON.parse(JSON.stringify(plan).replaceAll(root, '<repo>')) as OnboardingPlan;
}

describe('coolify onboarding dry-run plan', () => {
  it('reads a UI repo and prints the whole plan without leaking a secret', () => {
    webFixture();
    const plan = planCoolifyOnboarding(root, { tenantHostPrefix: 'intectest', previewDomain: '192.168.1.75.sslip.io' });
    expect(plan.decision).toBe('ok');
    expect(plan.facts).toMatchObject({
      uiFramework: 'next', port: 3001, basePath: '/tms', healthPath: '/tms',
      loginPath: '/api/auth/callback/credentials', multiTenantByHost: true,
      dockerfile: 'Dockerfile', buildCommand: 'next build', targetMigration: '20260101000000_init',
    });
    expect(plan.coolify).toMatchObject({
      previewHostTemplate: 'intectest.pr{{pr_id}}.192.168.1.75.sslip.io',
      httpsPort: 9443, basePath: '/tms', healthPath: '/tms', testBackend: 'intectest',
    });
    // Every external dependency has a default classification, and keep-original needs a person.
    expect(plan.dependencies.length).toBeGreaterThan(0);
    for (const dependency of plan.dependencies) {
      expect(dependency.classification).toBe('stub-or-disable');
      expect(dependency.needsHumanDecision).toBe(true);
    }
    expect(plan.dependencies.some((dep) => dep.kind === 'submodule' && dep.name === 'shared-ui')).toBe(true);
    // Secret findings carry a location, never the value.
    const json = JSON.stringify(plan);
    expect(json).not.toContain('FAKEFAKEFAKE');
    expect(json).not.toContain('postgres://real');
    expect(plan.secrets).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: '.env', kind: 'environment-file' }),
      expect.objectContaining({ file: 'src/config.ts', kind: 'stripe-live-key' }),
    ]));
    expect(plan.commands.length).toBeGreaterThan(4);
    expect(plan.exitCondition.length).toBe(3);
    expect(plan.offboarding).toHaveLength(3);
  });

  it('matches the dry-run snapshot for the sample repo', () => {
    webFixture();
    const plan = planCoolifyOnboarding(root, {
      tenantHostPrefix: 'intectest', previewDomain: 'example.test', appName: 'tms-web',
    });
    expect(stable(plan)).toMatchSnapshot();
  });

  it('refuses an API-only project, a multi-service compose project and a bad tenant label', () => {
    apiFixture();
    const api = planCoolifyOnboarding(path.join(root));
    expect(api.decision).toBe('refuse');
    expect(api.refusal).toMatch(/API-only/);

    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    composeFixture();
    const compose = planCoolifyOnboarding(root);
    expect(compose.decision).toBe('refuse');
    expect(compose.refusal).toMatch(/docker-compose/);

    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    webFixture();
    const badTenant = planCoolifyOnboarding(root, { tenantHostPrefix: 'Not_A_Label' });
    expect(badTenant.decision).toBe('refuse');
    expect(badTenant.refusal).toMatch(/DNS label/);
  });

  it('refuses a monorepo with more than one app', () => {
    write('package.json', JSON.stringify({ name: 'mono', dependencies: { next: '15.0.0' } }));
    write('apps/admin/package.json', '{"name":"admin"}');
    write('apps/shop/package.json', '{"name":"shop"}');
    const plan = planCoolifyOnboarding(root);
    expect(plan.decision).toBe('refuse');
    expect(plan.refusal).toMatch(/monorepo/);
  });

  it('renders the block, steps and exit condition for a person to confirm', () => {
    webFixture();
    const text = renderPlan(planCoolifyOnboarding(root, { previewDomain: 'example.test' }));
    expect(text).toContain('coolify block to add');
    expect(text).toContain('appUuid');
    expect(text).toContain('Exit condition');
    expect(text).not.toContain('sk_live_FAKE');
  });

  it('scales a measured build to a timeout of about 1.5x', () => {
    expect(previewTimeoutFromBuild(30)).toBe(45);
    expect(previewTimeoutFromBuild(4)).toBe(10);
    expect(previewTimeoutFromBuild(41)).toBe(62);
  });

  it('warns about a committed key file without reading it out', () => {
    write('deploy/id_rsa', 'not a real key');
    const warnings = scanForSecrets(root);
    expect(warnings).toEqual([{ file: 'deploy/id_rsa', line: 1, kind: 'credential-file' }]);
  });
});

describe('coolify onboarding apply contract', () => {
  function deps(overrides: Partial<ApplyDeps> = {}): ApplyDeps & { written: Record<string, unknown>[] } {
    const written: Record<string, unknown>[] = [];
    return {
      written,
      createProject: async () => ({ projectUuid: 'proj-1' }),
      createApp: async () => ({ appUuid: 'app-1' }),
      enablePreviews: async () => {},
      configureWebhook: async () => {},
      seedTestAccount: async () => {},
      runSmoke: async () => ({ ok: true, detail: 'health 200' }),
      writeProjectsEntry: (entry) => { written.push(entry); },
      notifyProjectBot: async () => {},
      ...overrides,
    };
  }

  function plan(): OnboardingPlan {
    webFixture();
    return planCoolifyOnboarding(root, { tenantHostPrefix: 'intectest', previewDomain: 'example.test' });
  }

  it('refuses to apply without explicit confirmation', async () => {
    const result = await applyOnboarding(plan(), deps(), { confirm: false });
    expect(result).toMatchObject({ ok: false, created: [], wroteRegistry: false });
    expect(result.error).toMatch(/confirmation/);
  });

  it('lists what exists and never writes the registry on a mid-way failure', async () => {
    const fake = deps({ enablePreviews: async () => { throw new Error('Coolify said no'); } });
    const result = await applyOnboarding(plan(), fake, { confirm: true });
    expect(result.ok).toBe(false);
    expect(result.wroteRegistry).toBe(false);
    expect(result.created).toEqual(['project:proj-1', 'app:app-1']);
    expect(result.error).toContain('Coolify said no');
    expect(fake.written).toHaveLength(0);
  });

  it('writes the block only after a green smoke test', async () => {
    const failing = deps({ runSmoke: async () => ({ ok: false, detail: 'login 401' }) });
    const bad = await applyOnboarding(plan(), failing, { confirm: true });
    expect(bad.ok).toBe(false);
    expect(bad.wroteRegistry).toBe(false);
    expect(failing.written).toHaveLength(0);

    const good = deps();
    const result = await applyOnboarding(plan(), good, { confirm: true });
    expect(result).toMatchObject({ ok: true, wroteRegistry: true });
    expect(good.written).toHaveLength(1);
    expect(good.written[0]).toMatchObject({ appUuid: 'app-1', testBackend: 'intectest' });
    // A secret never travels into the project entry.
    expect(JSON.stringify(good.written[0])).not.toContain('sk_live');
  });
});
