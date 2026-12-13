import fs from 'node:fs';
import path from 'node:path';
import {
  applyPreviewReap, planPreviewReap, realDockerPreviewRunner,
} from './docker-preview.js';
import { applyPreviewOnboarding, planPreviewOnboarding, renderPreviewPlan } from './onboarding.js';
import { parsePreviewConfig } from './preview-config.js';
import { loadTodosTolerant } from './preview-lifecycle.js';
import { removeProxyRoute, rotateProxyBasicAuth } from './preview-proxy.js';
import { removePreviewWorkerPid, type PreviewWorkerPhase } from './preview-runner.js';
import {
  buildPilotReport, renderPilotReport, runMongoReadOnlyProbe, type PilotTodo,
} from './preview-pilot.js';
import { serializeTodoDetail } from './preview-view.js';
import { runPreviewStep, testTodo } from './preview.js';
import { loadRegistry, saveRegistry, type ProjectRegistry } from './projects.js';
import { renderTable } from './table.js';
import { acquireLock, loadTodos, saveTodos, setQueuePaused, setTodoPriority } from './todos.js';
import {
  PREVIEW_LABEL, QA_LABEL, applyReap, capacityOf, diskGate, execDocker, listStackContainers, maxRunningPreviewsOf,
  planReap, previewContainers, previewRoundOf, previewTodoId, qaContainers, reapLine,
  suspectedOrphanStacks, unlabeledStackContainers, type StackContainer,
} from './verify.js';

function flexFlag(
  flags: Record<string, string | boolean>,
  key: string,
  argv: readonly string[] = process.argv.slice(2),
): string | null {
  const v = flags[key];
  if (typeof v === 'string' && v.trim()) return v.trim();
  const prefix = `--${key}=`;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith(prefix)) {
      const val = a.slice(prefix.length).trim();
      return val || null;
    }
    if (a === `--${key}` && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      return argv[i + 1].trim() || null;
    }
  }
  return null;
}

function parseTodoId(value: string | undefined, usage: string): number {
  if (!value) throw new Error(usage);
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`todo id must be a positive integer, got "${value}"`);
  return id;
}

function stackRow(c: StackContainer): string[] {
  const todo = c.labels['intec.todo'] ?? '-';
  return [c.name, c.state, c.image, todo, c.status || c.createdAt];
}

function previewStackRow(c: StackContainer): string[] {
  const todo = previewTodoId(c);
  const round = previewRoundOf(c);
  return [c.name, c.state, c.image, todo ? `#${todo}` : '-', round ? `r${round}` : '-', c.status || c.createdAt];
}

export function previewCommand(home: string, flags: Record<string, string | boolean>, positional: string[]): void {
  const [sub, target] = positional;
  if (sub === 'plan') {
    const repoDir = target ?? process.cwd();
    const plan = planPreviewOnboarding(repoDir, {
      home,
      tenantHostPrefix: flexFlag(flags, 'tenant') ?? undefined,
      previewDomain: flexFlag(flags, 'domain') ?? undefined,
      backendNetwork: flexFlag(flags, 'network') ?? undefined,
      mongoReadOnlyUriEnv: flexFlag(flags, 'mongo-ro-env') ?? undefined,
      envFile: flexFlag(flags, 'env-file') ?? undefined,
      testAccountFile: flexFlag(flags, 'test-account-file') ?? undefined,
    });
    if (flags.json === true) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(renderPreviewPlan(plan));
    }
    if (plan.decision !== 'ok') {
      process.exitCode = 1;
      return;
    }
    if (flags.apply === true) {
      const reg: ProjectRegistry = loadRegistry(home) ?? { version: 1, sessions: [] };
      const res = applyPreviewOnboarding(plan, (previewBlock) => {
        const parsed = parsePreviewConfig(previewBlock, `preview(${plan.facts.appName})`);
        const existing = reg.sessions.find((s) => s.name === plan.facts.appName);
        if (existing) {
          existing.preview = parsed;
        } else {
          reg.sessions.push({ name: plan.facts.appName, cwd: path.resolve(repoDir), role: 'dev', preview: parsed });
        }
        saveRegistry(home, reg);
      }, { confirm: true });
      if (!res.ok) {
        console.error(res.error);
        process.exitCode = 1;
      } else {
        console.log(`đã ghi khối preview: vào projects.yaml cho "${plan.facts.appName}"`);
      }
    }
    return;
  }

  if (sub === 'rotate-auth') {
    const username = flexFlag(flags, 'username') ?? undefined;
    const res = rotateProxyBasicAuth({ home, username });
    if (!res.ok) {
      console.error(`rotate-auth failed: ${res.error}`);
      process.exitCode = 1;
      return;
    }
    if (flags.json === true) {
      console.log(JSON.stringify({ ok: true, username: res.credentials.username, rotatedAt: res.credentials.rotatedAt }));
    } else {
      console.log(`đã xoay mật khẩu basic auth cho user "${res.credentials.username}" (${res.credentials.rotatedAt}) và reload proxy`);
    }
    return;
  }

  if (sub === 'probe' || sub === 'pilot-report') {
    if (!target) throw new Error(`usage: intec preview ${sub} <project>`);
    const reg = loadRegistry(home);
    const config = reg?.sessions.find((s) => s.name === target)?.preview;
    if (!config) throw new Error(`project "${target}" chưa có khối preview: trong projects.yaml (chạy intec preview plan <repo> --apply)`);

    if (sub === 'probe') {
      const rawTodo = flexFlag(flags, 'todo');
      const res = runMongoReadOnlyProbe({
        home, project: target, config,
        todoId: rawTodo ? parseTodoId(rawTodo, 'usage: intec preview probe <project> [--todo <id>]') : undefined,
        image: flexFlag(flags, 'image') ?? undefined,
      });
      if (flags.json === true) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`probe Mongo read-only (${res.network}): ${res.verdict}`);
        console.log(res.detail);
        for (const r of res.reach) console.log(`  ${r.ok ? 'ok ' : 'ERR'} ${r.target}${r.error ? ` (${r.error})` : ''}`);
      }
      if (res.verdict !== 'pass') process.exitCode = 1;
      return;
    }

    const capacity = capacityOf(reg ?? {});
    const queue = loadTodosTolerant(home);
    const report = buildPilotReport({
      home, project: target, config, floorGb: capacity.disk_floor_gb,
      maxRunningPreviews: maxRunningPreviewsOf(capacity), todos: queue.items as unknown as PilotTodo[],
    });
    const out = flags.json === true ? JSON.stringify(report, null, 2) : renderPilotReport(report);
    const file = flexFlag(flags, 'out');
    if (file) {
      fs.writeFileSync(file, `${out}\n`, 'utf-8');
      console.log(`đã ghi báo cáo vào ${file}`);
    } else {
      console.log(out);
    }
    return;
  }

  throw new Error('usage: intec preview <plan <repo> [--tenant <p>] [--mongo-ro-env <VAR>] [--apply] [--json] | rotate-auth [--json]'
    + ' | probe <project> [--todo <id>] [--image <img>] [--json] | pilot-report <project> [--out <file>] [--json]>');
}

export function todoShowJson(home: string, arg: string | undefined): void {
  const id = parseTodoId(arg, 'usage: intec todo show <id> --json');
  const queue = loadTodosTolerant(home);
  const item = queue.items.find((i) => i.id === id);
  if (!item) throw new Error(`no todo #${id} in the queue`);
  let reg: ProjectRegistry | null = null;
  try { reg = loadRegistry(home); } catch { reg = null; }
  const detail = serializeTodoDetail({ home, item, queue, registry: reg });
  console.log(JSON.stringify(detail, null, 2));
}

export async function todoTestCommand(home: string, arg: string | undefined, flags: Record<string, string | boolean>): Promise<void> {
  const id = parseTodoId(arg, 'usage: intec todo test <id> [--json]');
  const res = await testTodo(home, id, { log: (line) => console.log(line) });
  if (flags.json === true) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`todo #${id}: test -> ${res.action}`);
  }
}

export async function todoPreviewStepCommand(
  home: string,
  arg: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<void> {
  const id = parseTodoId(arg, 'usage: intec todo preview-step <id> [--round=<n>] [--phase=<linting|building|testing>]');
  const rawRound = flexFlag(flags, 'round');
  const round = rawRound ? Number(rawRound) : undefined;
  const rawPhase = flexFlag(flags, 'phase');
  const phase = rawPhase === 'linting' || rawPhase === 'building' || rawPhase === 'testing'
    ? (rawPhase as PreviewWorkerPhase)
    : undefined;
  try {
    const res = await runPreviewStep(home, id, {
      phase,
      round: round && Number.isInteger(round) ? round : undefined,
      log: (line) => console.log(line),
    });
    if (flags.json === true) console.log(JSON.stringify(res, null, 2));
    else console.log(`todo #${id}: preview-step (${phase ?? 'auto'}) -> ${res.action}`);
  } finally {
    removePreviewWorkerPid(home, id);
    try {
      const release = acquireLock(home);
      try {
        const q = loadTodosTolerant(home);
        const it = q.items.find((i) => i.id === id);
        if (it?.preview) {
          delete it.preview.workerPid;
          saveTodos(home, q);
        }
      } finally {
        release();
      }
    } catch {
      // best effort cleanup
    }
  }
}

export function todoQueueCommand(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const [action, arg1, arg2] = args;
  const project = flexFlag(flags, 'project') ?? undefined;
  if (action === 'pause') {
    const q = setQueuePaused(home, { global: !project, project, paused: true, actor: 'cli' });
    console.log(`queue paused (${project ? `project=${project}` : 'global'}) -> ${JSON.stringify(q.paused ?? {})}`);
    return;
  }
  if (action === 'resume') {
    const q = setQueuePaused(home, { global: !project, project, paused: false, actor: 'cli' });
    console.log(`queue resumed (${project ? `project=${project}` : 'global'}) -> ${JSON.stringify(q.paused ?? {})}`);
    return;
  }
  if (action === 'priority') {
    const id = parseTodoId(arg1, 'usage: intec todo queue priority <id> <n>');
    const p = Number(arg2);
    if (arg2 === undefined || !Number.isFinite(p)) throw new Error('usage: intec todo queue priority <id> <n>');
    const item = setTodoPriority(home, id, p, 'cli');
    console.log(`todo #${item.id}: priority = ${item.priority}`);
    return;
  }
  throw new Error('usage: intec todo queue <pause|resume [--project <name>]|priority <id> <n>>');
}

export function todoStackCommand(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const action = args[0];
  const usage = 'usage: intec todo stack list | intec todo stack reap [--apply] [--preview] [--qa] [--todo=<id>]';
  if (action !== 'list' && action !== 'reap') throw new Error(usage);

  let reg: ReturnType<typeof loadRegistry> = null;
  try { reg = loadRegistry(home); } catch (e) { console.log(`registry không đọc được, dùng capacity mặc định: ${String(e)}`); }
  const capacity = capacityOf(reg ?? {});
  const docker = execDocker;
  const listed = listStackContainers(docker);
  if (listed.error) {
    console.log(`docker: ${listed.error}`);
    process.exitCode = 1;
    return;
  }
  const gate = diskGate(capacity.disk_floor_gb, { docker });
  console.log(gate.detail);

  const containers = listed.containers;
  const running = containers.filter((c) => c.state === 'running');
  const qa = qaContainers(containers);
  const previews = previewContainers(containers);
  const unlabeled = unlabeledStackContainers(containers);
  const suspects = suspectedOrphanStacks(containers);

  if (action === 'list') {
    console.log(`${containers.length} container, ${running.length} đang chạy, ${previews.length} có nhãn ${PREVIEW_LABEL}=1, ${qa.length} có nhãn ${QA_LABEL}=1`);
    console.log('\nPreview containers (intec.preview=1):');
    console.log(renderTable(['name', 'state', 'image', 'todo', 'round', 'age'], previews.map(previewStackRow)));
    console.log('\nQA stacks (chỉ những container này mới có thể bị QA reaper dọn):');
    console.log(renderTable(['name', 'state', 'image', 'todo', 'age'], qa.map(stackRow)));
    const orphanList = suspects.length ? suspects : unlabeled;
    console.log(`\nContainer không nhãn / nghi bỏ quên (${orphanList.length}) — chỉ để đọc, không bao giờ tự dọn:`);
    console.log(renderTable(['name', 'state', 'image', 'compose project', 'age'], orphanList.map((c) => [
      c.name, c.state, c.image, c.labels['com.docker.compose.project'] ?? '-', c.status || c.createdAt,
    ])));
    return;
  }

  const rawTodo = flexFlag(flags, 'todo');
  const targetTodoId = rawTodo ? parseTodoId(rawTodo, usage) : undefined;
  const wantPreview = flags.preview === true || targetTodoId !== undefined || flags.qa !== true;
  const wantQa = flags.qa === true || (flags.preview !== true && targetTodoId === undefined);

  const queue = fs.existsSync(path.join(home, '.config', 'intec', 'todos.yaml')) ? loadTodos(home) : null;
  const todoState = (id: number): string | null => queue?.items.find((i) => i.id === id)?.state ?? null;

  const qaPlan = wantQa ? planReap({ containers, capacity, todoState, now: Date.now(), freeDiskGb: gate.freeGb }) : [];
  const previewPlan = wantPreview ? planPreviewReap({ containers, todoState, targetTodoId }) : [];

  for (const c of unlabeled) {
    if (SUSPECT_LOG_NEEDED(c)) console.log(`bỏ qua container không có nhãn intec: ${c.name}`);
  }

  if (qaPlan.length === 0 && previewPlan.length === 0) {
    console.log('không có stack QA hoặc preview nào cần dọn');
    return;
  }

  for (const cand of previewPlan) {
    console.log(`[preview] ${cand.container.name} (todo #${cand.todoId ?? '?'}, r${cand.round ?? '?'}) — ${cand.reasons.join(', ')}`);
  }
  for (const cand of qaPlan) console.log(`[qa] ${reapLine(cand)}`);

  if (flags.apply !== true) {
    console.log(`dry-run: ${previewPlan.length} preview + ${qaPlan.length} QA sẽ dọn, chưa xoá gì (thêm --apply để dọn thật)`);
    return;
  }

  let failedCount = 0;
  if (previewPlan.length > 0) {
    const pRes = applyPreviewReap(previewPlan, realDockerPreviewRunner);
    for (const name of pRes.reaped) console.log(`đã dọn preview: ${name}`);
    for (const skipped of pRes.skippedUnlabeled) console.log(`từ chối container thiếu nhãn preview: ${skipped}`);
    for (const f of pRes.failed) { console.log(`không dọn được preview ${f.name}: ${f.error}`); failedCount++; }
    for (const cand of previewPlan) {
      if (cand.todoId !== null) removeProxyRoute({ home, todoId: cand.todoId, runner: realDockerPreviewRunner });
    }
  }
  if (qaPlan.length > 0) {
    const qRes = applyReap(qaPlan, docker);
    for (const name of qRes.reaped) console.log(`đã dọn QA: ${name}`);
    for (const f of qRes.failed) { console.log(`không dọn được QA ${f.name}: ${f.error}`); failedCount++; }
  }
  if (failedCount > 0) process.exitCode = 1;
}

function SUSPECT_LOG_NEEDED(c: StackContainer): boolean {
  return Boolean(c.name);
}
