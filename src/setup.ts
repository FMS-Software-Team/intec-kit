import fs from 'node:fs';
import path from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { expandHome } from './paths.js';
import { promptNewPassword } from './dashboard/auth.js';

/**
 * `intec setup`: one pass that takes a machine from "nothing installed" to "queue
 * running". Every step reads its state from real files, so a second run skips what is
 * already done and resumes at the first step that is not.
 */

export type SetupStepId = 'doctor' | 'kit' | 'projects' | 'defaults' | 'password' | 'service';

export type SetupStatus = 'done' | 'applied' | 'skipped' | 'blocked' | 'failed';

export interface SetupStepResult {
  id: SetupStepId;
  title: string;
  status: SetupStatus;
  detail: string;
}

export interface ProjectInput {
  name: string;
  cwd: string;
}

export interface SetupDefaults {
  model: string | null;
  effort: string | null;
}

export interface SetupTools {
  nodeVersion: string;
  nodeOk: boolean;
  pi: string | null;
  orca: string | null;
  harnesses: string[];
}

export interface ServiceInstallOutcome {
  activated: boolean;
  skipped: string | null;
  artifacts: string[];
}

/** Everything a step needs from the rest of the CLI; wired in `commands.setup`. */
export interface SetupActions {
  harnesses(): string[];
  kitState(): { agents: string[]; pending: number };
  initKit(dryRun: boolean): void;
  installKit(dryRun: boolean): void;
  projects(): ProjectInput[];
  addProject(name: string, cwd: string): void;
  defaultsState(): SetupDefaults;
  setDefaults(defaults: SetupDefaults): void;
  webPasswordSet(): boolean;
  setWebPassword(password: string): void;
  webServiceInstalled(): boolean;
  installWebService(dryRun: boolean): ServiceInstallOutcome;
  legacyTimerUnits(): string[];
  removeLegacyTimer(dryRun: boolean): void;
  listModels(): { refs: string[]; error: string | null };
}

export interface SetupOptions {
  home: string;
  cwd: string;
  yes: boolean;
  reconfigure: boolean;
  dryRun: boolean;
  model: string | null;
  effort: string | null;
  passwordStdin: boolean;
  /** `--project name=path`, in the order given on the command line. */
  projects: ProjectInput[];
  /** Non-interactive is either `--yes` or a stdin that is not a terminal. */
  interactive: boolean;
}

export interface SetupDeps {
  actions: SetupActions;
  log: (line: string) => void;
  /** Test seam: probe result instead of looking at this machine. */
  tools?: SetupTools;
  prompter?: Prompter;
  interactive?: boolean;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  /** Test seam and the real PATH lookup used by the doctor step. */
  findOnPath?: (name: string) => string | null;
}

export interface SetupResult {
  results: SetupStepResult[];
  ok: boolean;
}

/** Thrown before anything is written when a non-interactive run cannot be completed. */
export class SetupInputError extends Error {
  constructor(readonly flags: string[]) {
    super(`thiếu cờ cho chế độ không tương tác: ${flags.join(', ')}`);
    this.name = 'SetupInputError';
  }
}

const EFFORT_HINTS = ['low', 'medium', 'high'];
const MAX_LISTED_MODELS = 40;

// ---------------------------------------------------------------------------
// argument helpers

export function projectNameFromPath(dir: string): string {
  const slug = path
    .basename(path.resolve(dir))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'project';
}

export function isGitRepo(dir: string): boolean {
  return fs.existsSync(path.join(dir, '.git'));
}

/** `--project name=path`; the path may contain `=`, so only the first one splits. */
export function parseProjectArg(value: string, home: string): ProjectInput {
  const eq = value.indexOf('=');
  if (eq <= 0 || eq === value.length - 1) {
    throw new Error(`--project cần dạng <name>=<path>, nhận "${value}"`);
  }
  const name = value.slice(0, eq).trim();
  const cwd = value.slice(eq + 1).trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error(`--project: tên dự án phải là lowercase-kebab, nhận "${name}"`);
  }
  if (!cwd) throw new Error(`--project ${name}: thiếu đường dẫn`);
  return { name, cwd: expandHome(cwd, home) };
}

export function parseSetupOptions(
  flags: Record<string, string | boolean>,
  repeated: Record<string, string[]>,
  base: { home: string; cwd: string; isTTY: boolean },
): SetupOptions {
  const yes = flags.yes === true;
  const projects: ProjectInput[] = [];
  const seen = new Set<string>();
  for (const value of repeated.project ?? []) {
    const parsed = parseProjectArg(value, base.home);
    if (seen.has(parsed.name)) continue;
    seen.add(parsed.name);
    projects.push(parsed);
  }
  const model = typeof flags.model === 'string' ? flags.model.trim() : '';
  const effort = typeof flags.effort === 'string' ? flags.effort.trim() : '';
  return {
    home: base.home,
    cwd: base.cwd,
    yes,
    reconfigure: flags.reconfigure === true,
    dryRun: flags['dry-run'] === true,
    model: model || null,
    effort: effort || null,
    passwordStdin: flags['password-stdin'] === true,
    projects,
    interactive: !yes && base.isTTY,
  };
}

// ---------------------------------------------------------------------------
// prompting

/** One readline interface reused across questions, and closed before raw-mode reads. */
export class Prompter {
  private rl: Interface | null = null;

  async ask(question: string): Promise<string> {
    this.rl ??= createInterface({ input: process.stdin, output: process.stdout });
    return (await this.rl.question(question)).trim();
  }

  async close(): Promise<void> {
    if (!this.rl) return;
    this.rl.close();
    this.rl = null;
  }
}

// ---------------------------------------------------------------------------
// doctor

const HARNESS_HINT = 'cài ít nhất một harness: pi (`npm install -g @earendil-works/pi-coding-agent`), omp, codex, hoặc claude code';

export function installHint(tool: 'node' | 'pi' | 'orca' | 'harness', platform: NodeJS.Platform): string {
  switch (tool) {
    case 'node':
      return 'cài Node >= 20: https://nodejs.org/en/download (hoặc qua nvm/fnm)';
    case 'pi':
      return 'cài pi: npm install -g @earendil-works/pi-coding-agent';
    case 'orca':
      if (platform === 'darwin') return 'cài Orca: brew install --cask stablyai/orca/orca (hoặc https://www.onorca.dev/download)';
      if (platform === 'win32') return 'cài Orca: tải installer từ https://www.onorca.dev/download';
      return 'cài Orca: tải AppImage/.deb/.rpm từ https://www.onorca.dev/download';
    case 'harness':
      return HARNESS_HINT;
  }
}

function toolProblems(tools: SetupTools): string[] {
  const problems: string[] = [];
  if (!tools.nodeOk) problems.push(`Node ${tools.nodeVersion} (cần >= 20)`);
  if (!tools.pi) problems.push('pi');
  if (!tools.orca) problems.push('orca-ide');
  if (tools.harnesses.length === 0) problems.push('harness');
  return problems;
}

// ---------------------------------------------------------------------------
// steps

type Outcome = { status: 'applied' | 'skipped'; detail: string };

interface Step {
  id: SetupStepId;
  title: string;
  /** Already satisfied by what is on disk right now. */
  done(): boolean;
  /** Tools this step cannot work without; empty when it can run. */
  blockedBy(): string[];
  /** Steps whose failure blocks this one. */
  dependsOn?: SetupStepId[];
  /** Flags a non-interactive run must provide when the step is not done. */
  requiredFlags(): string[];
  /** Human plan, printed before asking. */
  describe(): string;
  ask(): Promise<unknown>;
  apply(answer: unknown): Outcome | Promise<Outcome>;
}

interface StepContext {
  options: SetupOptions;
  actions: SetupActions;
  tools: SetupTools;
  platform: NodeJS.Platform;
  interactive: boolean;
  prompter: Prompter;
  log: (line: string) => void;
}

function normalize(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function reasonFor(missing: string[]): string {
  const labels: Record<string, string> = {
    pi: 'không tìm thấy pi trên PATH',
    harness: 'chưa có harness nào được cài',
    orca: 'không tìm thấy orca-ide trên PATH',
  };
  return missing.map((m) => labels[m] ?? m).join('; ');
}

function problemTool(problem: string): 'node' | 'pi' | 'orca' | 'harness' {
  if (problem === 'pi') return 'pi';
  if (problem === 'harness') return 'harness';
  if (problem.startsWith('Node')) return 'node';
  return 'orca';
}

function doctorStep(ctx: StepContext): Step {
  return {
    id: 'doctor',
    title: 'doctor',
    done: () => toolProblems(ctx.tools).length === 0,
    blockedBy: () => [],
    requiredFlags: () => [],
    describe: () => 'kiểm tra Node >= 20, pi, orca-ide và harness',
    ask: async () => ({}),
    apply: () => {
      const problems = toolProblems(ctx.tools);
      for (const problem of problems) {
        ctx.log(`  ! ${problem}: ${installHint(problemTool(problem), ctx.platform)}`);
      }
      throw new Error(`thiếu: ${problems.join(', ')} — xem hướng dẫn cài ở trên`);
    },
  };
}

function kitStep(ctx: StepContext): Step {
  return {
    id: 'kit',
    title: 'kit',
    done: () => {
      if (ctx.options.reconfigure) return false;
      const state = ctx.actions.kitState();
      return state.agents.length > 0 && state.pending === 0;
    },
    blockedBy: () => (ctx.tools.harnesses.length === 0 ? ['harness'] : []),
    requiredFlags: () => [],
    describe: () => {
      const state = ctx.actions.kitState();
      return state.agents.length === 0
        ? 'chưa detect được harness nào'
        : `${state.agents.join(', ')} — ${state.pending} resource cần cài`;
    },
    ask: async () => ({}),
    apply: () => {
      const state = ctx.actions.kitState();
      ctx.actions.initKit(ctx.options.dryRun);
      ctx.actions.installKit(ctx.options.dryRun);
      return {
        status: state.pending === 0 || ctx.options.dryRun ? 'skipped' : 'applied',
        detail: ctx.options.dryRun ? 'dry run — chưa cài gì' : `đã cài vào ${state.agents.join(', ')}`,
      };
    },
  };
}

function parseProjectsAnswer(answer: unknown): ProjectInput[] {
  return (answer as { add: ProjectInput[] }).add;
}

function projectsStep(ctx: StepContext): Step {
  const registry = new Map(ctx.actions.projects().map((p) => [p.name, p.cwd]));
  const pending = ctx.options.projects.filter((p) => !registry.has(p.name));
  const suggested: ProjectInput | null = isGitRepo(ctx.options.cwd)
    ? { name: projectNameFromPath(ctx.options.cwd), cwd: path.resolve(ctx.options.cwd) }
    : null;
  const suggestion = suggested && !registry.has(suggested.name) ? suggested : null;
  const done = () => {
    if (ctx.options.reconfigure) return false;
    if (pending.length > 0) return false;
    return registry.size > 0;
  };
  return {
    id: 'projects',
    title: 'dự án',
    done,
    blockedBy: () => [],
    requiredFlags: () => {
      if (ctx.options.dryRun) return [];
      if (registry.size > 0 || pending.length > 0 || suggestion) return [];
      return ['--project <name>=<path>'];
    },
    describe: () => (registry.size === 0
      ? 'chưa có dự án nào trong registry'
      : `${registry.size} dự án: ${[...registry.keys()].join(', ')}`),
    ask: async () => {
      const add: ProjectInput[] = [...pending];
      if (!ctx.interactive) {
        if (suggestion) add.push(suggestion);
        return { add };
      }
      if (suggestion) {
        const answer = await ctx.prompter.ask(`Thêm dự án "${suggestion.name}" (${suggestion.cwd})? [Y/n] `);
        if (!/^n/i.test(answer)) add.push(suggestion);
      }
      for (;;) {
        const line = await ctx.prompter.ask('Thêm dự án khác? <name>=<path> (Enter để bỏ qua): ');
        if (!line) break;
        const parsed = parseProjectArg(line, ctx.options.home);
        if (add.some((p) => p.name === parsed.name)) {
          ctx.log(`  = "${parsed.name}" đã có trong danh sách`);
          continue;
        }
        add.push(parsed);
      }
      return { add };
    },
    apply: (answer) => {
      const add = parseProjectsAnswer(answer);
      if (add.length === 0) return { status: 'skipped', detail: 'không thêm dự án nào' };
      if (ctx.options.dryRun) {
        return { status: 'skipped', detail: `dry run — sẽ thêm ${add.map((p) => p.name).join(', ')}` };
      }
      const added: string[] = [];
      for (const project of add) {
        if (registry.has(project.name)) continue;
        ctx.actions.addProject(project.name, project.cwd);
        added.push(project.name);
      }
      return {
        status: added.length ? 'applied' : 'skipped',
        detail: added.length ? `đã thêm ${added.join(', ')}` : 'registry đã có đủ',
      };
    },
  };
}

function parseModelAnswer(value: string, refs: string[]): string {
  const index = Number(value);
  if (Number.isInteger(index) && index >= 1 && index <= refs.length) return refs[index - 1];
  return value.trim();
}

function defaultsStep(ctx: StepContext): Step {
  const current = ctx.actions.defaultsState();
  const currentModel = normalize(current.model);
  const currentEffort = normalize(current.effort);
  // `--effort` alone must work: the stored model stays the model.
  const wantedModel = ctx.options.model ?? (currentModel || null);
  const wantedEffort = ctx.options.effort ?? (currentEffort || null);
  const done = () => {
    if (ctx.options.reconfigure) return false;
    if (ctx.options.model && ctx.options.model !== currentModel) return false;
    if (ctx.options.effort && ctx.options.effort !== currentEffort) return false;
    return currentModel !== '';
  };
  return {
    id: 'defaults',
    title: 'model/effort mặc định',
    done,
    // Choosing a model from `pi --list-models` needs pi; a `--model` flag does not.
    blockedBy: () => (ctx.interactive && !ctx.tools.pi && !ctx.options.model ? ['pi'] : []),
    requiredFlags: () => (wantedModel ? [] : ['--model <provider/id>']),
    describe: () => (currentModel
      ? `model ${currentModel}${currentEffort ? `, effort ${currentEffort}` : ''}`
      : 'chưa đặt model mặc định'),
    ask: async () => {
      if (!ctx.interactive) {
        return { model: wantedModel, effort: wantedEffort };
      }
      const { refs, error } = ctx.actions.listModels();
      if (error) ctx.log(`  ! ${error}`);
      if (refs.length) {
        for (const [i, ref] of refs.slice(0, MAX_LISTED_MODELS).entries()) ctx.log(`  ${i + 1}. ${ref}`);
        if (refs.length > MAX_LISTED_MODELS) ctx.log(`  ... và ${refs.length - MAX_LISTED_MODELS} model khác`);
      }
      const prompt = normalize(current.model) ? ` [${current.model}]` : '';
      const answer = await ctx.prompter.ask(`Chọn model (số hoặc provider/id)${prompt}: `);
      const model = answer ? parseModelAnswer(answer, refs) : wantedModel ?? normalize(current.model);
      const effortAnswer = await ctx.prompter.ask(
        `Effort mặc định (${EFFORT_HINTS.join('/')}; Enter = ${normalize(current.effort) || 'mặc định'}): `,
      );
      const effort = effortAnswer || wantedEffort || normalize(current.effort) || null;
      return { model, effort };
    },
    apply: (answer) => {
      const { model, effort } = answer as SetupDefaults;
      const next: SetupDefaults = { model: normalize(model) || null, effort: normalize(effort) || null };
      if (!next.model) {
        throw new Error('chưa có model mặc định; dùng --model <provider/id> để đặt');
      }
      if (normalize(current.model) === next.model && normalize(current.effort) === normalize(next.effort)) {
        return { status: 'skipped', detail: `đã đặt sẵn ${next.model}` };
      }
      if (ctx.options.dryRun) {
        return { status: 'skipped', detail: `dry run — sẽ đặt ${next.model}${next.effort ? `, effort ${next.effort}` : ''}` };
      }
      ctx.actions.setDefaults(next);
      return { status: 'applied', detail: `${next.model}${next.effort ? `, effort ${next.effort}` : ''}` };
    },
  };
}

function passwordStep(ctx: StepContext): Step {
  return {
    id: 'password',
    title: 'mật khẩu web',
    done: () => (ctx.options.reconfigure ? false : ctx.actions.webPasswordSet()),
    blockedBy: () => [],
    requiredFlags: () => (ctx.options.passwordStdin || ctx.options.dryRun ? [] : ['--password-stdin']),
    describe: () => (ctx.actions.webPasswordSet() ? 'đã đặt mật khẩu' : 'chưa đặt mật khẩu'),
    ask: async () => ({}),
    apply: async () => {
      if (ctx.options.dryRun) {
        return { status: 'skipped', detail: 'dry run — sẽ đặt mật khẩu' };
      }
      // Raw-mode reads need the terminal, so the readline interface must be closed first.
      await ctx.prompter.close();
      const password = await promptNewPassword(ctx.options.passwordStdin || !ctx.interactive);
      ctx.actions.setWebPassword(password);
      return { status: 'applied', detail: 'đã đặt mật khẩu (mọi phiên web cũ bị thu hồi)' };
    },
  };
}

function serviceStep(ctx: StepContext): Step {
  const legacy = ctx.actions.legacyTimerUnits();
  return {
    id: 'service',
    title: 'web service',
    done: () => (ctx.options.reconfigure ? false : ctx.actions.webServiceInstalled() && legacy.length === 0),
    blockedBy: () => [],
    dependsOn: ['password'],
    requiredFlags: () => [],
    describe: () => (ctx.actions.webServiceInstalled() ? 'service đã cài' : 'chưa cài service'),
    ask: async () => ({}),
    apply: () => {
      if (ctx.options.dryRun) {
        const note = legacy.length ? `, gỡ ${legacy.map((f) => path.basename(f)).join(', ')}` : '';
        return { status: 'skipped', detail: `dry run — sẽ cài service${note}` };
      }
      if (legacy.length) {
        ctx.actions.removeLegacyTimer(false);
        ctx.log(`  đã gỡ unit cũ: ${legacy.map((f) => path.basename(f)).join(', ')}`);
      }
      const result = ctx.actions.installWebService(false);
      return {
        status: 'applied',
        detail: result.activated
          ? `đã bật service (${result.artifacts.join(', ')})`
          : `đã ghi ${result.artifacts.join(', ')} — ${result.skipped ?? 'chưa bật service'}`,
      };
    },
  };
}

function buildSteps(ctx: StepContext): Step[] {
  return [
    doctorStep(ctx),
    kitStep(ctx),
    projectsStep(ctx),
    defaultsStep(ctx),
    passwordStep(ctx),
    serviceStep(ctx),
  ];
}

// ---------------------------------------------------------------------------
// run

export function probeTools(
  actions: SetupActions,
  options: { nodeVersion?: string; pi?: string | null; orca?: string | null; platform?: NodeJS.Platform; find?: (name: string) => string | null } = {},
): SetupTools {
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const find = options.find;
  const pi = options.pi === undefined ? find?.('pi') ?? null : options.pi;
  const orca = options.orca === undefined ? find?.('orca-ide') ?? null : options.orca;
  return {
    nodeVersion,
    nodeOk: Number(nodeVersion.split('.')[0]) >= 20,
    pi,
    orca,
    harnesses: actions.harnesses(),
  };
}

function symbol(status: SetupStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'applied':
      return '+';
    case 'skipped':
      return '·';
    case 'blocked':
      return '!';
    case 'failed':
      return '✗';
  }
}

export async function runSetup(options: SetupOptions, deps: SetupDeps): Promise<SetupResult> {
  const log = deps.log;
  const platform = deps.platform ?? process.platform;
  const interactive = deps.interactive ?? options.interactive;
  const prompter = deps.prompter ?? new Prompter();
  const tools = deps.tools ?? probeTools(deps.actions, { find: deps.findOnPath, nodeVersion: deps.nodeVersion });
  const ctx: StepContext = {
    options, actions: deps.actions, tools, platform, interactive, prompter, log,
  };
  const steps = buildSteps(ctx);

  if (!interactive) {
    const missing = [...new Set(steps
      .filter((step) => !step.done() && step.blockedBy().length === 0)
      .flatMap((step) => step.requiredFlags()))];
    if (missing.length) {
      await prompter.close();
      throw new SetupInputError(missing);
    }
  }

  log(`intec setup — ${options.home}${options.dryRun ? ' (DRY RUN)' : ''}`);
  const results: SetupStepResult[] = [];
  const failed = new Set<SetupStepId>();
  try {
    for (const step of steps) {
      if (step.done()) {
        results.push({ id: step.id, title: step.title, status: 'done', detail: step.describe() });
        continue;
      }
      const blocked = step.blockedBy();
      const dependency = (step.dependsOn ?? []).find((id) => failed.has(id));
      if (blocked.length || dependency) {
        const why = blocked.length ? reasonFor(blocked) : `bước "${dependency}" chưa xong`;
        results.push({ id: step.id, title: step.title, status: 'blocked', detail: why });
        failed.add(step.id);
        continue;
      }
      log(`\n${step.title}: ${step.describe()}`);
      try {
        const answer = await step.ask();
        const outcome = await step.apply(answer);
        results.push({ id: step.id, title: step.title, status: outcome.status, detail: outcome.detail });
      } catch (e) {
        if (e instanceof SetupInputError) throw e;
        failed.add(step.id);
        results.push({
          id: step.id,
          title: step.title,
          status: 'failed',
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }
  } finally {
    await prompter.close();
  }

  log('');
  for (const result of results) {
    log(`${symbol(result.status)} ${result.title}: ${result.detail}`);
  }
  return { results, ok: results.every((r) => r.status !== 'failed' && r.status !== 'blocked') };
}
