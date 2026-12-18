import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SLICE_CONFIG, PREVIEW_DEFAULT_BUILD, PREVIEW_DEFAULT_KEEP_HOURS,
  PREVIEW_DEFAULT_MAX_TEST_ROUNDS, PREVIEW_DEFAULT_PROXY_PORT, PREVIEW_DEFAULT_RUN,
  PREVIEW_DEFAULT_TIMEOUT_MIN, defaultPreviewBaseDomain, parseEnvFileContent, resolvePreviewFile,
  validateMongoReadOnlyConfig, type PreviewProjectConfig,
} from './preview-config.js';
import { detectRepoLintScripts, type RepoLintScripts } from './preview-lint.js';
import { readSliceStatus, type SliceStatus } from './preview-stats.js';
import { validateVerifySpec } from './preview-verify-spec.js';

export type DependencyClass = 'build-for-test' | 'stub-or-disable' | 'keep-original';

export interface RepoFacts {
  root: string;
  appName: string;
  uiFramework: string | null;
  apiOnly: boolean;
  hasHealthz: boolean;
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
  usesMongo: boolean;
  lintScripts: RepoLintScripts;
  buildCommand: string | null;
  targetMigration: string | null;
  hasPrisma: boolean;
}

export interface PlannedDependency {
  name: string;
  kind: 'external-service' | 'submodule';
  classification: DependencyClass;
  needsHumanDecision: boolean;
  note: string;
}

export interface SecretWarning {
  file: string;
  line: number;
  kind: string;
}

export interface FilePermissionCheck {
  label: string;
  path: string;
  exists: boolean;
  modeOk: boolean;
  note: string;
}

export interface OnboardingCommand {
  step: string;
  command: string;
  dryRun: string;
}

export interface PreviewOnboardingPlan {
  repo: string;
  decision: 'ok' | 'refuse';
  refusal: string | null;
  facts: RepoFacts;
  slice: SliceStatus;
  sliceUnitText: string;
  permissionChecks: FilePermissionCheck[];
  dependencies: PlannedDependency[];
  secrets: SecretWarning[];
  commands: OnboardingCommand[];
  testDb: { script: string; targetMigration: string | null; dryRun: string };
  testAccount: { path: string; note: string };
  previewTimeoutMin: number;
  buildMeasurement: string;
  exitCondition: string[];
  offboarding: string[];
  preview: Record<string, unknown>;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.turbo', 'vendor']);
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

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

function detectHealthz(root: string): boolean {
  const candidates = [
    'app/healthz/route.ts', 'app/healthz/route.js', 'src/app/healthz/route.ts',
    'pages/api/healthz.ts', 'src/pages/api/healthz.ts', 'src/healthz.ts',
  ];
  if (candidates.some((rel) => exists(root, rel))) return true;
  for (const file of walk(root, 500)) {
    if (!/\.(ts|js|mjs|cjs|go|py)$/i.test(file)) continue;
    try {
      const stat = fs.statSync(file);
      if (stat.size > 256 * 1024) continue;
      if (/['"`]\/healthz['"`]/.test(fs.readFileSync(file, 'utf-8'))) return true;
    } catch {
      // ignore unreadable file
    }
  }
  return false;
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
    'src/app/login/page.tsx', 'app/demo/login/page.tsx',
  ];
  return candidates.some((rel) => exists(root, rel)) ? '/login' : null;
}

function detectMultiTenant(root: string): boolean {
  for (const rel of ['middleware.ts', 'src/middleware.ts', 'middleware.js', 'src/middleware.js']) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    if (/host(name)?|subdomain|tenant/i.test(fs.readFileSync(full, 'utf-8'))) return true;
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
      if (/^services\s*:/.test(line)) { inServices = true; continue; }
      if (inServices && /^\S/.test(line)) { inServices = false; continue; }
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

function readEnvNames(root: string): string[] {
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
    const dirs = listDir(root, 'prisma/migrations').filter((n) => fs.existsSync(path.join(migrations, n))).sort();
    return { target: dirs.at(-1) ?? null, hasPrisma: true };
  }
  return { target: null, hasPrisma: exists(root, 'prisma/schema.prisma') };
}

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

export function renderSliceUnitFile(): string {
  const s = DEFAULT_SLICE_CONFIG;
  return [
    '[Unit]',
    'Description=Resource ceiling for intec Docker preview builds and containers',
    '',
    '[Slice]',
    `MemoryHigh=${s.memoryHigh}`,
    `MemoryMax=${s.memoryMax}`,
    `MemorySwapMax=${s.memorySwapMax}`,
    `CPUQuota=${s.cpuQuota}`,
    `TasksMax=${s.tasksMax}`,
  ].join('\n');
}

function checkPrivateFileMode(label: string, filePath: string): FilePermissionCheck {
  if (!fs.existsSync(filePath)) {
    return { label, path: filePath, exists: false, modeOk: false, note: 'chưa tạo — cần tạo quyền 0600' };
  }
  const st = fs.statSync(filePath);
  const modeOk = (st.mode & 0o077) === 0;
  return {
    label,
    path: filePath,
    exists: true,
    modeOk,
    note: modeOk ? '0600 ok' : `quyền quá rộng (${(st.mode & 0o777).toString(8)}) — chạy chmod 0600 ${filePath}`,
  };
}

export interface PreviewPlanOptions {
  home?: string;
  tenantHostPrefix?: string;
  previewDomain?: string;
  proxyPort?: number;
  backendNetwork?: string;
  appName?: string;
  mongoReadOnlyUriEnv?: string;
  envFile?: string;
  testAccountFile?: string;
  base?: string;
  brief?: string;
  sliceCgroupPath?: string;
  cgroupDriver?: string;
}

export function planPreviewOnboarding(repoDir: string, options: PreviewPlanOptions = {}): PreviewOnboardingPlan {
  const home = options.home ?? os.homedir();
  const root = path.resolve(repoDir);
  const pkg = readJson<Record<string, unknown>>(path.join(root, 'package.json'));
  const appName = options.appName ?? path.basename(root);
  const dockerfile = ['Dockerfile', 'dockerfile', 'Dockerfile.prod'].find((n) => exists(root, n)) ?? null;
  const compose = detectCompose(root);
  const submodules = detectSubmodules(root);
  const ui = detectUi(pkg, root);
  const apiOnly = ui === null;
  const hasHealthz = detectHealthz(root);
  const basePath = detectBasePath(root);
  const port = detectPort(root, dockerfile);
  const loginPath = detectLogin(root, pkg);
  const multiTenantByHost = detectMultiTenant(root);
  const envNames = readEnvNames(root);
  const migration = detectMigration(root);
  const lintScripts = detectRepoLintScripts(root);
  const scripts = (pkg?.scripts ?? {}) as Record<string, string>;
  const deps = { ...((pkg?.dependencies ?? {}) as Record<string, string>), ...((pkg?.devDependencies ?? {}) as Record<string, string>) };
  const usesMongo = envNames.some((n) => /MONGO/i.test(n)) || Boolean(deps.mongodb || deps.mongoose)
    || Boolean(compose?.services.some((s) => /mongo/i.test(s)));

  const monorepoApps: string[] = [];
  for (const dir of ['apps', 'packages']) {
    for (const entry of listDir(root, dir)) {
      if (fs.existsSync(path.join(root, dir, entry, 'package.json'))) monorepoApps.push(`${dir}/${entry}`);
    }
  }

  const healthPath = apiOnly ? '/healthz' : (basePath || '/');
  const facts: RepoFacts = {
    root, appName, uiFramework: ui, apiOnly, hasHealthz, port, basePath, healthPath,
    loginPath, multiTenantByHost, dockerfile, compose, monorepoApps, submodules,
    envNames, usesMongo, lintScripts, buildCommand: scripts.build ?? null,
    targetMigration: migration.target, hasPrisma: migration.hasPrisma,
  };

  let refusal: string | null = null;
  if (apiOnly && !hasHealthz) {
    refusal = 'API-only repo thiếu endpoint /healthz trả { commit, imageDigest, builtAt } (R-V25).';
  } else if (compose && compose.services.length > 1) {
    refusal = `docker-compose project (${compose.services.length} services): multi-service preview nằm ngoài phạm vi.`;
  } else if (monorepoApps.length > 1) {
    refusal = `monorepo có ${monorepoApps.length} apps: preview từng app nằm ngoài phạm vi.`;
  }

  const tenantHostPrefix = options.tenantHostPrefix ?? appName.replace(/[^a-z0-9-]/g, '-').toLowerCase();
  if (options.tenantHostPrefix && !DNS_LABEL.test(options.tenantHostPrefix)) {
    refusal = refusal ?? `tenantHostPrefix "${options.tenantHostPrefix}" không phải DNS label hợp lệ.`;
  }

  if (options.brief) {
    const specCheck = validateVerifySpec(options.brief);
    if (!specCheck.ok) refusal = refusal ?? `verify spec lỗi (${specCheck.reason}) — mỗi AC phải khai type: api | ui.`;
  }

  const defaultEnvPath = options.envFile ?? `~/.config/intec/stacks/${appName}.env`;
  const defaultAccountPath = options.testAccountFile ?? `~/.config/intec/test-accounts/${appName}.json`;
  const resolvedEnvPath = resolvePreviewFile(defaultEnvPath, home);
  const resolvedAccountPath = resolvePreviewFile(defaultAccountPath, home);
  const permissionChecks: FilePermissionCheck[] = [
    checkPrivateFileMode('envFile', resolvedEnvPath),
    checkPrivateFileMode('testAccountFile', resolvedAccountPath),
  ];

  const envVars = fs.existsSync(resolvedEnvPath) ? parseEnvFileContent(fs.readFileSync(resolvedEnvPath, 'utf-8')) : undefined;
  if (usesMongo) {
    if (!options.mongoReadOnlyUriEnv) {
      refusal = refusal ?? 'Repo dùng MongoDB nhưng thiếu credential read-only (--mongo-ro-env / sharedDb.mongo.readOnlyUriEnv).';
    } else {
      try {
        validateMongoReadOnlyConfig(
          { sharedDb: { mongo: { requiredReadOnly: true, readOnlyUriEnv: options.mongoReadOnlyUriEnv } } },
          envVars,
        );
      } catch (e) {
        refusal = refusal ?? (e instanceof Error ? e.message : String(e));
      }
    }
  }

  const domain = options.previewDomain ?? defaultPreviewBaseDomain();
  const proxyPort = options.proxyPort ?? PREVIEW_DEFAULT_PROXY_PORT;
  const slice = readSliceStatus({ cgroupPath: options.sliceCgroupPath, cgroupDriver: options.cgroupDriver });
  const sliceUnitText = renderSliceUnitFile();

  const dependencies: PlannedDependency[] = [
    ...(compose ? compose.services.filter((s) => s !== appName).map((name): PlannedDependency => ({
      name, kind: 'external-service', classification: 'stub-or-disable', needsHumanDecision: true,
      note: 'Phân loại rõ: build-for-test, stub-or-disable, hoặc keep-original.',
    })) : []),
    ...submodules.map((sub): PlannedDependency => ({
      name: sub.name, kind: 'submodule', classification: 'keep-original', needsHumanDecision: false,
      note: `Submodule tại ${sub.path}: dùng submodules: "archive" để đóng gói sạch vào build context.`,
    })),
    ...envNames.filter((n) => /(URL|HOST|KEY|TOKEN|SECRET|SMTP|REDIS|DATABASE|MONGO|BUCKET)/.test(n)).map((name): PlannedDependency => ({
      name, kind: 'external-service', classification: /MONGO/i.test(name) ? 'keep-original' : 'stub-or-disable',
      needsHumanDecision: !/MONGO/i.test(name),
      note: /MONGO/i.test(name) ? 'Bắt buộc dùng user Mongo read-only cho shared test DB.' : 'Đưa giá trị test vào envFile 0600.',
    })),
  ];

  const preview: Partial<PreviewProjectConfig> & Record<string, unknown> = {
    previewBaseDomain: domain,
    proxyPort,
    backendNetwork: options.backendNetwork ?? 'bridge',
    tenantHostPrefix,
    base: options.base ?? 'dev',
    port,
    ...(basePath ? { basePath } : {}),
    healthPath,
    ...(loginPath ? { loginPath } : {}),
    ...(apiOnly ? { apiOnly: true } : {}),
    dockerfile: dockerfile ?? 'Dockerfile',
    envFile: defaultEnvPath,
    testAccountFile: defaultAccountPath,
    testBackend: tenantHostPrefix,
    ...(submodules.length > 0 ? { submodules: 'archive' as const } : {}),
    ...(usesMongo && options.mongoReadOnlyUriEnv ? {
      sharedDb: { mongo: { requiredReadOnly: true as const, readOnlyUriEnv: options.mongoReadOnlyUriEnv } },
    } : {}),
    previewTimeoutMin: PREVIEW_DEFAULT_TIMEOUT_MIN,
    previewKeepHours: PREVIEW_DEFAULT_KEEP_HOURS,
    maxTestRounds: PREVIEW_DEFAULT_MAX_TEST_ROUNDS,
    build: { ...PREVIEW_DEFAULT_BUILD },
    run: { ...PREVIEW_DEFAULT_RUN },
  };

  return {
    repo: root,
    decision: refusal ? 'refuse' : 'ok',
    refusal,
    facts,
    slice,
    sliceUnitText,
    permissionChecks,
    dependencies,
    secrets: scanForSecrets(root),
    commands: [
      { step: 'Cài systemd slice (cần root — không tự sudo)', command: 'sudo tee /etc/systemd/system/intec-preview.slice && sudo systemctl daemon-reload && sudo systemctl start intec-preview.slice', dryRun: '# in unit file bên dưới; giữ trần RAM 10G' },
      { step: 'Tạo envFile & testAccountFile quyền 0600', command: `install -m 0600 /dev/null ${defaultEnvPath} && install -m 0600 /dev/null ${defaultAccountPath}`, dryRun: `# lưu ở ~/.config/intec/, tuyệt đối không commit` },
      { step: 'Kiểm tra read-only DB probe từ container', command: 'intec preview probe <project> [--todo <id>]', dryRun: '# insert phải bị từ chối (Unauthorized); ghi được => đỏ, dừng' },
      { step: 'Đo build đầu tiên & hiệu chỉnh previewTimeoutMin', command: 'intec preview pilot-report <project>', dryRun: '# đề xuất previewTimeoutMin, disk_floor_gb, max_running_previews từ số đo thật' },
      { step: 'Thêm khối preview: vào ~/.config/intec/projects.yaml', command: 'intec preview plan <repo> --apply', dryRun: '# chỉ ghi sau khi xác nhận' },
    ],
    testDb: {
      script: `~/.config/intec/stacks/${appName}-seed.sh`,
      targetMigration: migration.target,
      dryRun: 'Chỉ seed bản ghi tiền tố ik<todo>r<round>-; không migrate/reset schema.',
    },
    testAccount: {
      path: defaultAccountPath,
      note: 'File 0600 chứa QA_USERNAME / QA_PASSWORD riêng cho môi trường test.',
    },
    previewTimeoutMin: PREVIEW_DEFAULT_TIMEOUT_MIN,
    buildMeasurement: 'Đo build thật lần đầu rồi đặt previewTimeoutMin ≈ ceil(phút * 1.5).',
    exitCondition: [
      `GET https://${tenantHostPrefix}.t<id>.${domain}:${proxyPort}${healthPath} trả 2xx qua Caddy basic auth`,
      'Header x-intec-image-digest khớp image_digest trong container label',
      'AI tester tạo plans/reports/verdict.md với db_state: shared',
    ],
    offboarding: [
      'Gỡ khối preview: khỏi ~/.config/intec/projects.yaml',
      'Chạy intec todo stack reap --apply để dọn container & route proxy',
      'KHÔNG xoá/drop test database khi người vận hành chưa xác nhận rõ ràng',
    ],
    preview,
  };
}

export function renderPreviewPlan(plan: PreviewOnboardingPlan): string {
  const lines: string[] = [
    `Docker Preview onboarding plan — ${plan.facts.appName}`,
    `repo: ${plan.repo}`,
    `decision: ${plan.decision}${plan.refusal ? ` — ${plan.refusal}` : ''}`,
    '',
    'Repo facts:',
    `  ui: ${plan.facts.uiFramework ?? '(none — apiOnly)'} · port ${plan.facts.port} · basePath ${plan.facts.basePath || '/'}`,
    `  health ${plan.facts.healthPath} (hasHealthz=${plan.facts.hasHealthz ? 'yes' : 'no'}) · login ${plan.facts.loginPath ?? '(none)'}`,
    `  dockerfile ${plan.facts.dockerfile ?? '(none)'} · submodules ${plan.facts.submodules.length} · lint scripts: ${plan.facts.lintScripts.scripts.join(', ') || '(none)'}`,
    `  env names: ${plan.facts.envNames.join(', ') || '(none)'}`,
    '',
    `Host slice (${DEFAULT_SLICE_CONFIG.name}): ${plan.slice.status}`,
    ...(plan.slice.status === 'none' ? [
      '  CẢNH BÁO: thiếu /etc/systemd/system/intec-preview.slice — hãy nhờ admin cài bằng root (không tự sudo):',
      ...plan.sliceUnitText.split('\n').map((l) => `    ${l}`),
    ] : []),
    '',
    '0600 file checks:',
    ...plan.permissionChecks.map((c) => `  - ${c.label}: ${c.path} (${c.note})`),
    '',
    'Dependencies:',
    ...(plan.dependencies.length
      ? plan.dependencies.map((d) => `  - ${d.name} [${d.kind}] -> ${d.classification} (${d.note})`)
      : ['  (none)']),
    '',
    'Secret warnings (never copied):',
    ...(plan.secrets.length ? plan.secrets.map((s) => `  - ${s.file}:${s.line} ${s.kind}`) : ['  (none)']),
    '',
    'Steps:',
    ...plan.commands.map((c, i) => `  ${i + 1}. ${c.step}\n     ${c.dryRun}`),
    '',
    'Offboarding:',
    ...plan.offboarding.map((o) => `  - ${o}`),
    '',
    `preview block:\n${JSON.stringify(plan.preview, null, 2)}`,
  ];
  return lines.join('\n');
}

export function applyPreviewOnboarding(
  plan: PreviewOnboardingPlan,
  writeRegistryEntry: (preview: Record<string, unknown>) => void,
  opts: { confirm: boolean },
): { ok: boolean; error: string | null; wroteRegistry: boolean } {
  if (!opts.confirm) {
    return { ok: false, error: 'apply requires explicit confirmation (--apply)', wroteRegistry: false };
  }
  if (plan.decision !== 'ok') {
    return { ok: false, error: plan.refusal ?? 'plan refused', wroteRegistry: false };
  }
  writeRegistryEntry(plan.preview);
  return { ok: true, error: null, wroteRegistry: true };
}
