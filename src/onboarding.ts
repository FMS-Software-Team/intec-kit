import fs from 'node:fs';
import path from 'node:path';

/**
 * The onboarding planner behind `intec coolify plan`: it reads a repository and prints a DRY-RUN
 * plan for enabling Coolify PR previews. It never writes the target repo, never copies a secret
 * and never calls Coolify; the skill performs the confirmed apply through Coolify (MCP or API).
 */

export type DependencyClass = 'build-for-test' | 'stub-or-disable' | 'keep-original';

export interface RepoFacts {
  root: string;
  appName: string;
  uiFramework: string | null;
  port: number;
  basePath: string;
  healthPath: string;
  loginPath: string | null;
  multiTenantByHost: boolean;
  dockerfile: string | null;
  compose: { file: string; services: string[] } | null;
  monorepoApps: string[];
  submodules: { name: string; path: string }[];
  envNames: string[];
  buildCommand: string | null;
  targetMigration: string | null;
  hasPrisma: boolean;
}

export interface PlannedDependency {
  name: string;
  kind: 'external-service' | 'submodule';
  classification: DependencyClass;
  /** `keep-original` may only be chosen by a person, never by the planner. */
  needsHumanDecision: boolean;
  note: string;
}

export interface SecretWarning {
  file: string;
  line: number;
  kind: string;
}

export interface OnboardingCommand {
  step: string;
  command: string;
  dryRun: string;
}

export interface OnboardingPlan {
  repo: string;
  decision: 'ok' | 'refuse';
  refusal: string | null;
  facts: Omit<RepoFacts, 'root'> & { root: string };
  dependencies: PlannedDependency[];
  secrets: SecretWarning[];
  commands: OnboardingCommand[];
  testDb: { script: string; targetMigration: string | null; dryRun: string };
  testAccount: { seed: string; note: string };
  previewTimeoutMin: number;
  buildMeasurement: string;
  exitCondition: string[];
  offboarding: string[];
  notify: string;
  coolify: Record<string, unknown>;
  projectsEntry: Record<string, unknown>;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.turbo', 'vendor']);

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function exists(root: string, rel: string): boolean {
  return fs.existsSync(path.join(root, rel));
}

function listDir(root: string, rel: string): string[] {
  try {
    return fs.readdirSync(path.join(root, rel));
  } catch {
    return [];
  }
}

/** A bounded walk: enough to inventory a repo, never a full disk scan. */
function walk(root: string, limit = 4000): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    if (out.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (entry.name.startsWith('.') && !/^\.env(\.|$)/.test(entry.name) && entry.name !== '.gitmodules') continue;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push(full);
    }
  };
  visit(root);
  return out;
}

function detectUi(pkg: Record<string, unknown> | null, root: string): string | null {
  const deps = {
    ...((pkg?.dependencies ?? {}) as Record<string, string>),
    ...((pkg?.devDependencies ?? {}) as Record<string, string>),
  };
  const frameworks: [string, string][] = [
    ['next', 'next'], ['nuxt', 'nuxt'], ['@angular/core', 'angular'], ['svelte', 'svelte'],
    ['vue', 'vue'], ['react', 'react'],
  ];
  for (const [dep, name] of frameworks) if (deps[dep]) return name;
  if (listDir(root, 'app').length || listDir(root, 'pages').length) return 'file-routing-ui';
  return null;
}

function detectPort(root: string, dockerfile: string | null): number {
  if (dockerfile) {
    const text = fs.readFileSync(path.join(root, dockerfile), 'utf-8');
    const expose = /^\s*EXPOSE\s+(\d+)/m.exec(text);
    if (expose) return Number(expose[1]);
    const envPort = /ENV\s+PORT[=\s]+(\d+)/.exec(text);
    if (envPort) return Number(envPort[1]);
  }
  return 3000;
}

function detectBasePath(root: string): string {
  for (const file of ['next.config.js', 'next.config.mjs', 'next.config.ts']) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf-8');
    const match = /basePath\s*:\s*['"`]([^'"`]+)['"`]/.exec(text);
    if (match) return match[1].replace(/\/+$/, '');
  }
  return '';
}

function detectLogin(root: string, pkg: Record<string, unknown> | null): string | null {
  const deps = {
    ...((pkg?.dependencies ?? {}) as Record<string, string>),
    ...((pkg?.devDependencies ?? {}) as Record<string, string>),
  };
  if (deps['next-auth']) return '/api/auth/callback/credentials';
  const candidates = [
    'app/login/page.tsx', 'app/login/page.ts', 'pages/login.tsx', 'src/pages/login.tsx',
    'src/app/login/page.tsx',
  ];
  return candidates.some((rel) => exists(root, rel)) ? '/login' : null;
}

function detectMultiTenant(root: string): boolean {
  for (const rel of ['middleware.ts', 'src/middleware.ts', 'middleware.js', 'src/middleware.js']) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf-8');
    if (/host(name)?|subdomain|tenant/i.test(text)) return true;
  }
  return false;
}

function detectCompose(root: string): { file: string; services: string[] } | null {
  for (const file of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) continue;
    const services: string[] = [];
    let inServices = false;
    for (const line of fs.readFileSync(full, 'utf-8').split(/\r?\n/)) {
      if (/^services\s*:/.test(line)) {
        inServices = true;
        continue;
      }
      if (inServices && /^\S/.test(line)) {
        inServices = false;
        continue;
      }
      const match = inServices ? /^\s{2}([a-zA-Z0-9._-]+)\s*:/.exec(line) : null;
      if (match) services.push(match[1]);
    }
    return { file, services };
  }
  return null;
}

function detectSubmodules(root: string): { name: string; path: string }[] {
  const file = path.join(root, '.gitmodules');
  if (!fs.existsSync(file)) return [];
  const out: { name: string; path: string }[] = [];
  let current: { name?: string; path?: string } = {};
  for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
    const header = /^\[submodule\s+"([^"]+)"\]/.exec(line.trim());
    if (header) {
      if (current.path) out.push({ name: current.name ?? current.path, path: current.path });
      current = { name: header[1] };
      continue;
    }
    const value = /^\s*(path|url)\s*=\s*(.+)$/.exec(line);
    if (value && value[1] === 'path') current.path = value[2].trim();
  }
  if (current.path) out.push({ name: current.name ?? current.path, path: current.path });
  return out;
}

function envNames(root: string): string[] {
  const names = new Set<string>();
  for (const file of ['.env.example', '.env.sample', '.env.template']) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf-8').split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
      if (match) names.add(match[1]);
    }
  }
  return [...names].sort();
}

function detectMigration(root: string): { target: string | null; hasPrisma: boolean } {
  const migrations = path.join(root, 'prisma', 'migrations');
  if (fs.existsSync(migrations)) {
    const dirs = listDir(root, 'prisma/migrations').filter((name) => fs.existsSync(path.join(migrations, name))).sort();
    return { target: dirs.at(-1) ?? null, hasPrisma: true };
  }
  return { target: null, hasPrisma: exists(root, 'prisma/schema.prisma') };
}

/** Warns only: a committed production secret is a finding for a person, never something to copy. */
export function scanForSecrets(root: string): SecretWarning[] {
  const patterns: { kind: string; re: RegExp }[] = [
    { kind: 'stripe-live-key', re: /sk_live_[A-Za-z0-9]{8,}/ },
    { kind: 'aws-access-key', re: /AKIA[0-9A-Z]{12,}/ },
    { kind: 'private-key', re: /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/ },
    { kind: 'github-token', re: /gh[pousr]_[A-Za-z0-9]{20,}/ },
    { kind: 'slack-token', re: /xox[abpr]-[A-Za-z0-9-]{10,}/ },
  ];
  const warnings: SecretWarning[] = [];
  for (const file of walk(root)) {
    const rel = path.relative(root, file);
    const base = path.basename(file);
    if (/^\.env(\.|$)/.test(base) && base !== '.env.example') {
      warnings.push({ file: rel, line: 1, kind: 'environment-file' });
      continue;
    }
    if (/\.(pem|key|p12|pfx)$/i.test(base) || /^id_(rsa|ed25519)$/.test(base)) {
      warnings.push({ file: rel, line: 1, kind: 'credential-file' });
      continue;
    }
    if (fs.statSync(file).size > 512 * 1024) continue;
    const text = fs.readFileSync(file, 'utf-8');
    text.split(/\r?\n/).forEach((line, index) => {
      for (const pattern of patterns) {
        if (pattern.re.test(line)) warnings.push({ file: rel, line: index + 1, kind: pattern.kind });
      }
    });
  }
  return warnings;
}

function classifyDependency(name: string): PlannedDependency {
  if (/(postgres|mysql|maria|redis|mongo|rabbit|kafka|elastic|minio|s3)/i.test(name)) {
    return {
      name, kind: 'external-service', classification: 'stub-or-disable', needsHumanDecision: true,
      note: 'Classify explicitly: build-for-test starts it in the preview, stub-or-disable removes the dependency from the test build, keep-original reuses the shared instance (a human decision).',
    };
  }
  return {
    name, kind: 'external-service', classification: 'stub-or-disable', needsHumanDecision: true,
    note: 'External service: default is stub-or-disable in the test build; keep-original needs a human decision.',
  };
}

/** `previewTimeoutMin` is measured, not guessed: 1.5x of the first real build, at least 10 minutes. */
export function previewTimeoutFromBuild(minutes: number): number {
  return Math.max(10, Math.ceil(minutes * 1.5));
}

export interface PlanOptions {
  /** Tenant code / first hostname label; must be a DNS label. */
  tenantHostPrefix?: string;
  /** Domain the preview hosts live under, e.g. `192.168.1.75.sslip.io`. */
  previewDomain?: string;
  httpsPort?: number;
  appName?: string;
}

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

export function planCoolifyOnboarding(repoDir: string, options: PlanOptions = {}): OnboardingPlan {
  const root = path.resolve(repoDir);
  const pkg = readJson<Record<string, unknown>>(path.join(root, 'package.json'));
  const appName = options.appName ?? path.basename(root);
  const dockerfile = ['Dockerfile', 'dockerfile', 'Dockerfile.prod'].find((name) => exists(root, name)) ?? null;
  const compose = detectCompose(root);
  const submodules = detectSubmodules(root);
  const ui = detectUi(pkg, root);
  const basePath = detectBasePath(root);
  const port = detectPort(root, dockerfile);
  const loginPath = detectLogin(root, pkg);
  const multiTenantByHost = detectMultiTenant(root);
  const names = envNames(root);
  const migration = detectMigration(root);
  const scripts = ((pkg?.scripts ?? {}) as Record<string, string>);
  const monorepoApps: string[] = [];
  for (const dir of ['apps', 'packages']) {
    for (const entry of listDir(root, dir)) {
      if (fs.existsSync(path.join(root, dir, entry, 'package.json'))) monorepoApps.push(`${dir}/${entry}`);
    }
  }

  const facts: RepoFacts = {
    root, appName, uiFramework: ui, port, basePath, healthPath: basePath || '/', loginPath,
    multiTenantByHost, dockerfile, compose, monorepoApps, submodules, envNames: names,
    buildCommand: scripts.build ?? null, targetMigration: migration.target, hasPrisma: migration.hasPrisma,
  };

  let refusal: string | null = null;
  if (!ui) {
    refusal = 'API-only project: Coolify previews need a UI to test; out of scope for now.';
  } else if (compose && compose.services.length > 1) {
    refusal = `docker-compose project (${compose.services.length} services): multi-service previews are out of scope for now.`;
  } else if (monorepoApps.length > 1) {
    refusal = `monorepo with ${monorepoApps.length} apps: per-app previews are out of scope for now.`;
  }

  const tenantHostPrefix = options.tenantHostPrefix ?? appName.replace(/[^a-z0-9-]/g, '-').toLowerCase();
  if (options.tenantHostPrefix && !DNS_LABEL.test(options.tenantHostPrefix)) {
    refusal = refusal ?? `tenantHostPrefix "${options.tenantHostPrefix}" is not a valid DNS label.`;
  }
  const domain = options.previewDomain ?? '<preview-domain>';
  const httpsPort = options.httpsPort ?? 9443;

  const dependencies: PlannedDependency[] = [
    ...(compose ? compose.services.filter((service) => service !== appName).map(classifyDependency) : []),
    ...submodules.map((submodule): PlannedDependency => ({
      name: submodule.name,
      kind: 'submodule',
      classification: 'stub-or-disable',
      needsHumanDecision: true,
      note: `Private submodule at ${submodule.path}: Coolify cannot clone it with the deploy key. Plan: disable submodules on the app, warn, and require a successful test build before writing the block.`,
    })),
    ...names
      .filter((name) => /(URL|HOST|KEY|TOKEN|SECRET|SMTP|REDIS|DATABASE|BUCKET)/.test(name))
      .map(classifyDependency),
  ];

  const secrets = scanForSecrets(root);
  const envNamesText = names.length ? names.join(', ') : '(no .env.example)';

  const coolify: Record<string, unknown> = {
    appUuid: '<app-uuid-from-coolify>',
    maxTestRounds: 3,
    previewTimeoutMin: 45,
    fallbackPollMin: 5,
    previewHostTemplate: `${tenantHostPrefix}.pr{{pr_id}}.${domain}`,
    httpsPort,
    ...(basePath ? { basePath } : {}),
    healthPath: basePath || '/',
    ...(loginPath ? { loginPath } : {}),
    testAccountFile: `~/.config/intec/test-accounts/${appName}.json`,
    testBackend: tenantHostPrefix,
    forbiddenAreas: ['real payment provider', 'production data'],
    base: 'main',
  };

  return {
    repo: root,
    decision: refusal ? 'refuse' : 'ok',
    refusal,
    facts: { ...facts },
    dependencies,
    secrets,
    commands: [
      { step: 'Create the Coolify project', command: `coolify project create ${appName}`, dryRun: `# would create project ${appName}` },
      { step: 'Create the application from the repo', command: `coolify app create --project ${appName} --repo <git-url>`, dryRun: '# would create the app and pick the Dockerfile' },
      { step: 'Enable PR previews with the host template', command: 'coolify app update --previews true', dryRun: `# would set preview host ${String(coolify.previewHostTemplate)}` },
      { step: 'Configure the webhook notification', command: 'coolify app webhook set --url <intec>/hooks/coolify/<token>', dryRun: '# would point the deployment webhook at intec web' },
      { step: 'Seed the test account (idempotent, random password never printed)', command: 'bash <report-dir>/seed-test-account.sh', dryRun: '# dry-run lists the upsert; the password is written only to the account file' },
      { step: 'Bootstrap the test database', command: 'bash <report-dir>/bootstrap-test-db.sh', dryRun: '# dry-run lists SQL and the target migration, then stops' },
      { step: 'Measure the first build', command: 'coolify deployment list --app <uuid>', dryRun: '# record minutes, then set previewTimeoutMin ≈ 1.5x' },
      { step: 'Smoke test the preview', command: 'curl -fsS https://<preview-host>:<port><healthPath>', dryRun: '# exit condition: health 2xx, test login works, one page after login is 200' },
      { step: 'Notify the owning project bot before enabling', command: 'mausbot send --thread <id> "<message>"', dryRun: '# would notify the project bot' },
      { step: 'Write the coolify block', command: 'intec project add ... (or edit projects.yaml by hand)', dryRun: '# only after the smoke test passes; no secret is written here' },
    ],
    testDb: {
      script: `<report-dir>/bootstrap-test-db.sh`,
      targetMigration: migration.target,
      dryRun: `# re-runnable; lists SQL and target migration ${migration.target ?? '(unknown — no prisma/migrations)'} then exits`,
    },
    testAccount: {
      seed: `<report-dir>/seed-test-account.sh`,
      note: 'Idempotent upsert with a random password that is never printed; only the account file gets it.',
    },
    previewTimeoutMin: 45,
    buildMeasurement: 'Measure the first preview build, then set previewTimeoutMin ≈ 1.5x (minimum 10).',
    exitCondition: [
      'Preview built for a draft PR at the branch head SHA',
      `GET ${basePath || '/'} returns 2xx over HTTPS on the preview host`,
      'The test account logs in and one page after login returns 200',
    ],
    offboarding: [
      'Remove the coolify block from the project entry',
      'Delete the Coolify application and its previews',
      'Keep the test database data unless a human explicitly confirms dropping it',
    ],
    notify: `Notify the ${appName} project bot before enabling previews.`,
    coolify,
    projectsEntry: {
      // No secret ever lands here: the account lives in its own 0600 file.
      envNames: envNamesText,
      dockerfile: dockerfile ?? '(none — the repo needs one)',
      port,
      buildCommand: scripts.build ?? '(none declared)',
      submodules: submodules.length ? submodules.map((submodule) => submodule.path) : [],
    },
  };
}

/** A compact human-readable rendering; `--json` prints the plan object instead. */
export function renderPlan(plan: OnboardingPlan): string {
  const lines: string[] = [
    `Coolify onboarding plan — ${plan.facts.appName}`,
    `repo: ${plan.facts.root}`,
    `decision: ${plan.decision}${plan.refusal ? ` — ${plan.refusal}` : ''}`,
    '',
    'Repo facts:',
    `  ui: ${plan.facts.uiFramework ?? '(none)'}  ·  port ${plan.facts.port}  ·  basePath ${plan.facts.basePath || '/'}`,
    `  health ${plan.facts.healthPath}  ·  login ${plan.facts.loginPath ?? '(unknown)'}  ·  multi-tenant-by-host ${plan.facts.multiTenantByHost ? 'yes' : 'no'}`,
    `  dockerfile ${plan.facts.dockerfile ?? '(none)'}  ·  env names: ${plan.facts.envNames.join(', ') || '(none)'}`,
    '',
    'External dependencies (each needs an explicit classification):',
    ...(plan.dependencies.length
      ? plan.dependencies.map((dep) => `  - ${dep.name} [${dep.kind}] → ${dep.classification}${dep.needsHumanDecision ? ' (needs decision)' : ''}`)
      : ['  (none found)']),
    '',
    'Secret warnings (never copied):',
    ...(plan.secrets.length
      ? plan.secrets.map((secret) => `  - ${secret.file}:${secret.line} ${secret.kind}`)
      : ['  (none)']),
    '',
    'Steps:',
    ...plan.commands.map((step, index) => `  ${index + 1}. ${step.step}\n     ${step.dryRun}`),
    '',
    `Test DB: ${plan.testDb.script} (target migration ${plan.testDb.targetMigration ?? 'unknown'})`,
    `Test account: ${plan.testAccount.seed}`,
    `Timeout: ${plan.buildMeasurement}`,
    '',
    'Exit condition:',
    ...plan.exitCondition.map((item) => `  - ${item}`),
    '',
    'Offboarding:',
    ...plan.offboarding.map((item) => `  - ${item}`),
    '',
    `coolify block to add after a successful smoke test:\n${JSON.stringify(plan.coolify, null, 2)}`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// apply: only after explicit confirmation, and the registry is written last

export interface ApplyDeps {
  createProject(input: { name: string }): Promise<{ projectUuid: string }>;
  createApp(input: Record<string, unknown>): Promise<{ appUuid: string }>;
  enablePreviews(appUuid: string): Promise<void>;
  configureWebhook(appUuid: string, path: string): Promise<void>;
  seedTestAccount(): Promise<void>;
  runSmoke(): Promise<{ ok: boolean; detail: string }>;
  writeProjectsEntry(entry: Record<string, unknown>): void;
  notifyProjectBot(message: string): Promise<void>;
}

export interface ApplyResult {
  ok: boolean;
  created: string[];
  error: string | null;
  wroteRegistry: boolean;
}

/**
 * A mid-way failure lists what already exists and never writes `projects.yaml`, so a re-run can
 * find the same resources instead of duplicating them.
 */
export async function applyOnboarding(
  plan: OnboardingPlan,
  deps: ApplyDeps,
  options: { confirm: boolean },
): Promise<ApplyResult> {
  if (!options.confirm) {
    return { ok: false, created: [], error: 'apply needs explicit human confirmation', wroteRegistry: false };
  }
  if (plan.decision !== 'ok') {
    return { ok: false, created: [], error: plan.refusal ?? 'plan refused', wroteRegistry: false };
  }
  const created: string[] = [];
  try {
    await deps.notifyProjectBot(plan.notify);
    const project = await deps.createProject({ name: plan.facts.appName });
    created.push(`project:${project.projectUuid}`);
    const app = await deps.createApp({ ...plan.projectsEntry, name: plan.facts.appName });
    created.push(`app:${app.appUuid}`);
    await deps.enablePreviews(app.appUuid);
    created.push(`previews:${app.appUuid}`);
    await deps.configureWebhook(app.appUuid, '<intec>/hooks/coolify/<token>');
    created.push(`webhook:${app.appUuid}`);
    await deps.seedTestAccount();
    created.push('test-account');
    const smoke = await deps.runSmoke();
    if (!smoke.ok) throw new Error(`smoke test failed: ${smoke.detail}`);
    deps.writeProjectsEntry({ ...plan.coolify, appUuid: app.appUuid });
    return { ok: true, created, error: null, wroteRegistry: true };
  } catch (e) {
    return {
      ok: false,
      created,
      error: e instanceof Error ? e.message : String(e),
      wroteRegistry: false,
    };
  }
}
