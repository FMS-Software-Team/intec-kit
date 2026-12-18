/** `intec todo` and `intec preview`: the per-machine work queue. */
import { csvFlag } from '../args.js';
import { renderTable } from '../table.js';
import { loadRegistry, type ProjectRegistry } from '../projects.js';
import {
  addTodo, approveTodo, attachTodoPr, cancelTodo, closeTodo, dispatchNow, loadTodos, probeNotifyThread, readBriefFile, requireTodo,
  replyTodo, resolveRunner, resolveTimer, retryTodo, runQueue, sendTodo,
  todosNeedingInput, todosPath, todoShowLines, unblockTodo, updateQueueSettings,
  verifyConfigOf, verifyTodo, waitForTodos, TIMER_INTERVAL_MAX,
  TIMER_INTERVAL_MIN, WAIT_SUCCESS_STATES, CI_MAX_FIX_ROUNDS, type DispatchNowResult, type TimerPatch, type TodoItem, type TodoQueue,
  type WaitOutcome,
} from '../todos.js';
import { capacityOf, diskGate, execDocker, pickVerifySlot, verifyOutDir } from '../verify.js';
import {
  previewCommand, todoPreviewStepCommand, todoQueueCommand, todoShowJson, todoStackCommand, todoTestCommand,
} from '../preview-cli.js';

const TODO_USAGE = `usage: intec todo <command>

commands:
  add                   queue a settled brief: --brief-file <f>|- --project a[,b]
                        [--agent pi] [--name <name>] [--skill "<tên> [--đối-số]"]
                        [--after 1,2] [--notify-thread <id>] [--now] [--verify]
                        model/effort không truyền ở đây: khai runner: trong
                        ~/.config/intec/projects.yaml hoặc đặt defaults ở intec web (Cài đặt);
                        --skill ghi đè runner.skill/defaults.skill (mặc định ak-vibe --beta)
  verify <id>           run the project's own verify: up/health/seed/test/down in the worker's
                        worktree, QA_* env, exit code decides (--json, --dry-run prints the plan)
  test <id>             chạy QA smoke + AI tester trên preview stack của todo
  preview-step <id>     chạy 1 pha preview (linting|building|testing) cho todo worker
  queue <subcommand>    pause | resume [--project <name>] | priority <id> <n>
  stack list            preview + QA stacks + containers nghi bỏ quên; chỉ để đọc
  stack reap [--apply]  dry run: dọn stack preview/QA đủ điều kiện (--preview, --qa, --todo=<id>)
  list                  queued work (--json, --all includes approved/cancelled)
  ask                   running agents waiting for you, with their question (--json)
  show <id> [--json]    one todo as a tree (--json outputs serialized detail JSON)
  reply <id> <answer>   type the answer into that agent's terminal and submit it
                        (or --text-file <f>|-)
  send <id> <request>   hand more work to a done/failed worker and run it again: types
                        into its live agent terminal, or launches an agent in its worktree
                        (or --text-file <f>|-); with no free slot the request waits on the
                        todo and the next: intec todo run sends it — --replace swaps the
                        request already waiting
  run                   one pass: reconcile running agents, then dispatch to fill slots;
                        reports done/failed/questions to each --notify-thread, one
                        message per thread; after defaults.notify.maxAttempts failures
                        (1..10, default 3) the event is marked notifyGaveUp and not retried
  timer show            print the dispatch schedule: seconds between passes and the run window
  timer set             change it: [--interval <${TIMER_INTERVAL_MIN}-${TIMER_INTERVAL_MAX}>] [--window <HH:MM-HH:MM>|off]
                        (off or an empty window means 24/7; the next pass picks it up)
  notify-test           check the notify setup without sending: --thread <id> runs
                        openmausbot send --dry-run and prints the CLI and send id
  retry <id>            requeue a failed todo
  cancel <id>           cancel a ready/failed/blocked/done todo
  pr <id> --url <url>    attach the GitHub PR / GitLab MR whose CI gates done and approve;
                        re-running with a new URL replaces it and resets the CI state
  ci <id> [--json]      last CI conclusion: pending|green|red|none, sha, failed jobs
  approve <id>          mark a done todo approved and merged, unlocking its dependents;
                        refuses unless CI is green (--force --reason "<text>" overrides)
  close <id>            remove the todo's worktrees through Orca, then mark it closed
                        [--force] [--keep-branch] [--dry-run] [--json]
                        done/approved/cancelled settle it; failed/blocked keep state
                        and error; --force drops uncommitted work; orphans go too
  unblock <id>          requeue a blocked todo
  wait <id[,id]>        block until the todos finish: exit 0 done/approved,
                        2 failed/cancelled/blocked, 3 timeout, 4 an agent waits for you
                        [--timeout <s>] [--interval <s>] [--ignore-input] [--json]`;

function optionalFlag(flags: Record<string, string | boolean>, key: string): string | null {
  const value = flags[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseTodoId(value: string | undefined, usage: string): number {
  if (!value) throw new Error(usage);
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`todo id must be a positive integer, got "${value}"`);
  return id;
}

function parseAfter(value: string | boolean | undefined): number[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  return value.split(',').map((part) => {
    const id = Number(part.trim());
    if (!Number.isInteger(id) || id <= 0) throw new Error(`--after expects todo ids, got "${part.trim()}"`);
    return id;
  });
}

/** Model and effort are resolved at run time, so `todo add` refuses to pin them per todo. */
const RUN_MODEL_FLAGS: readonly string[] = ['model', 'effort'];

/**
 * Flags of the two-session review intec no longer runs. They are refused rather than ignored, so a
 * script that still passes them never believes a review will happen.
 */
const REMOVED_REVIEW_FLAGS: readonly string[] = [
  'review', 'review-rounds', 'review-agent', 'review-model', 'review-effort', 'review-timeout',
];

function rejectRunModelFlags(flags: Record<string, string | boolean>): void {
  const removed = REMOVED_REVIEW_FLAGS.filter((key) => flags[key] !== undefined);
  if (removed.length > 0) {
    throw new Error(`intec todo add không còn hỗ trợ ${removed.map((key) => `--${key}`).join(', ')}: `
      + 'intec đã bỏ review hai phiên — worker tự review bằng skill của nó rồi mở PR');
  }
  const named = RUN_MODEL_FLAGS.filter((key) => flags[key] !== undefined);
  if (named.length === 0) return;
  throw new Error(`intec todo add không nhận ${named.map((key) => `--${key}`).join(', ')}: `
    + 'model/effort được resolve lúc chạy từ ~/.config/intec/projects.yaml (runner:) '
    + 'và defaults — khai ở đó hoặc ở intec web → Cài đặt');
}

/** Every flag `todo add` reads, plus the global `--home`; the refused ones are named separately. */
const TODO_ADD_FLAGS: readonly string[] = [
  'brief-file', 'project', 'agent', 'name', 'after', 'notify-thread', 'skill', 'now', 'verify', 'home', 'help',
  ...RUN_MODEL_FLAGS, ...REMOVED_REVIEW_FLAGS,
];

/**
 * A flag `todo add` does not know is refused instead of ignored. The usual cause is an unquoted
 * skill: `--skill ak-vibe --beta` leaves `--beta` as a flag of its own, and the todo would run
 * the skill without it.
 */
function rejectUnknownAddFlags(flags: Record<string, string | boolean>): void {
  const unknown = Object.keys(flags).filter((key) => !TODO_ADD_FLAGS.includes(key));
  if (unknown.length === 0) return;
  const named = unknown.map((key) => `--${key}`).join(', ');
  const skill = typeof flags.skill === 'string' ? flags.skill : null;
  const hint = skill
    ? `; nếu đó là đối số của skill, đặt cả skill trong ngoặc kép: --skill "${[skill, ...unknown.map((key) => `--${key}`)].join(' ')}"`
    : '';
  throw new Error(`intec todo add không nhận ${named}${hint}`);
}

function todoAdd(home: string, flags: Record<string, string | boolean>): void {
  rejectUnknownAddFlags(flags);
  const file = optionalFlag(flags, 'brief-file');
  if (!file) throw new Error(`intec todo add requires --brief-file <f>|-\n\n${TODO_USAGE}`);
  rejectRunModelFlags(flags);
  const item = addTodo(home, {
    projects: csvFlag(flags.project) ?? [],
    brief: readBriefFile(home, file),
    // Absent flags stay undefined so the queue defaults from `intec web` Settings apply.
    agent: optionalFlag(flags, 'agent') ?? undefined,
    name: optionalFlag(flags, 'name'),
    after: parseAfter(flags.after),
    // Kept raw so a blank value is rejected instead of silently dropping the thread.
    notifyThread: typeof flags['notify-thread'] === 'string' ? flags['notify-thread'] : undefined,
    // Validated by addTodo, so the CLI, MCP and the queue file share one rule.
    skill: typeof flags.skill === 'string' ? flags.skill : undefined,
  });
  const { registry } = readRegistry(home);
  const queue = loadTodos(home);
  const effective = resolveRunner(registry, item, queue);
  const modelNote = effective.model
    ? ` (runner ${effective.model}${effective.effort ? `, effort ${effective.effort}` : ''})`
    : '';
  console.log(`todo #${item.id} added: ${item.name} [${item.projects.join(',')}]${modelNote} — ${item.state}`);
  console.log(`  skill: ${effective.skill}${item.skill ? ' (ghi đè trên todo)' : ''}`);
  if (flags.verify === true) console.log(`  verify: ${verifyNote(home, item)}`);
  if (item.notifyThread) console.log(`  reports to chat thread ${item.notifyThread} when it ends or asks`);
  if (flags.now !== true) {
    console.log('queued; intec web dispatches it at the next 90s pass (or run: intec todo run)');
    return;
  }
  console.log(nowDispatchMessage(dispatchNow(home, item.id, { log: (line) => console.log(line) })));
}

/**
 * The line `todo add --now` ends with. A todo the pass had to leave for later is still queued, not
 * a failure: it is said so plainly and the command exits 0.
 */
export function nowDispatchMessage({ item, deferred }: DispatchNowResult): string {
  if (deferred) return `todo #${item.id} giữ ${item.state}, sẽ giao ở lượt sau: ${deferred}`;
  return `dispatched #${item.id} → ${item.worktreePath ?? '(no path)'} (${item.agent}${item.branch ? `, ${item.branch}` : ''})`;
}

/** Every notify field is explicit, so a script sees them even before the first report. */
function withNotifyState(item: TodoItem, queue: TodoQueue, registry: ProjectRegistry | null): Record<string, unknown> {
  // `legacyReviewer` is internal cleanup state of the upgrade, never part of the output.
  const { legacyReviewer: _legacyReviewer, ...shown } = item;
  return {
    ...shown,
    warning: item.warning ?? null,
    verify: item.verify ?? null,
    verifySlot: item.verifySlot ?? null,
    verifyOut: item.verifyOut ?? null,
    notifyThread: item.notifyThread ?? null,
    notified: item.notified ?? [],
    notifyError: item.notifyError ?? null,
    notifyAttempts: item.notifyAttempts ?? 0,
    lastNotifyAt: item.lastNotifyAt ?? null,
    notifyGaveUp: item.notifyGaveUp ?? null,
    notifyGaveUpKey: item.notifyGaveUpKey ?? null,
    // A follow-up waiting for a slot, so a script sees the queue instead of only its absence.
    pendingSend: item.pendingSend ?? null,
    // The effective models of the next run, so a script never re-implements the precedence.
    runner: resolveRunner(registry, item, queue),
  };
}

/** The registry as the CLI sees it: a broken file is reported, never read as "no verify block". */
function readRegistry(home: string): { registry: ProjectRegistry | null; error: string | null } {
  try {
    return { registry: loadRegistry(home), error: null };
  } catch (e) {
    return { registry: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** `--verify` states an intent; only a project that declares the block actually runs it. */
function verifyNote(home: string, item: TodoItem): string {
  const { registry, error } = readRegistry(home);
  if (error) return `registry không đọc được: ${error}`;
  const config = verifyConfigOf(registry, item);
  if (!config) return `dự án "${item.projects[0]}" chưa khai verify: trong projects.yaml — bỏ qua bước verify`;
  return `${config.kind} · test "${config.test}" chạy sau khi worker xong`;
}

function todoVerify(home: string, arg: string | undefined, flags: Record<string, string | boolean>): void {
  const id = parseTodoId(arg, 'usage: intec todo verify <id> [--dry-run] [--json]');
  if (flags['dry-run'] === true) {
    verifyDryRun(home, id);
    return;
  }
  const outcome = verifyTodo(home, id, { log: (line) => console.log(line) });
  const item = outcome.item;
  if (!outcome.ran && !item.verify) {
    console.log(`#${id}: dự án chưa khai verify: — không có gì để chạy`);
    return;
  }
  if (flags.json === true) {
    console.log(JSON.stringify({
      id: item.id, state: item.state, verify: item.verify ?? null, verifySlot: item.verifySlot ?? null,
      verifyOut: item.verifyOut ?? null, error: item.error,
    }, null, 2));
    return;
  }
  for (const line of todoShowLines(item, loadTodos(home), readRegistry(home).registry)) console.log(line);
  if (item.verify?.state !== 'passed') process.exitCode = 1;
}

/**
 * Prints the plan and runs nothing: the ceiling, the port slot, the disk gate and every command
 * the project declared. For a `kind: none` project it says so, because "no stack" is a decision.
 */
function verifyDryRun(home: string, id: number): void {
  const item = requireTodo(loadTodos(home), id);
  const { registry, error } = readRegistry(home);
  if (error) {
    console.log(`#${id}: registry không đọc được: ${error}`);
    process.exitCode = 1;
    return;
  }
  const config = verifyConfigOf(registry, item);
  if (!config) {
    console.log(`#${id}: dự án "${item.projects[0]}" chưa khai verify: — không có gì để chạy`);
    return;
  }
  const capacity = capacityOf(registry ?? {});
  console.log(diskGate(capacity.disk_floor_gb, { docker: execDocker }).detail);
  const usedSlots = loadTodos(home).items
    .filter((i) => i.id !== id && i.verify?.state === 'running' && typeof i.verifySlot === 'number')
    .map((i) => i.verifySlot as number);
  const slot = pickVerifySlot({ ports: config.ports, capacity, usedSlots });
  console.log(`#${id} ${item.name} · ${config.kind} · worktree ${item.worktreePath ?? '-'}`);
  if (config.kind === 'none') console.log('không có stack, dùng test đơn vị');
  else console.log(`${config.kind}: up → health → seed → test${config.warm ? '' : ' → down'}`);
  for (const step of ['up', 'health', 'seed', 'test', 'down'] as const) {
    const command = config[step];
    if (command) console.log(`  ${step}: ${command}`);
  }
  const outDir = verifyOutDir(home, id, new Date());
  console.log(`  slot ${slot ?? '(hết slot)'} · QA_PROJECT ${config.namespace}-${slot ?? '?'} · out ${outDir}`);
  console.log('dry-run: chưa chạy lệnh nào');
}

/** Delegates stack listing and reaping to src/preview-cli.ts (preview + QA). */
function todoStack(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  todoStackCommand(home, flags, args);
}

function todoList(home: string, flags: Record<string, string | boolean>): void {
  const queue = loadTodos(home);
  const { registry } = readRegistry(home);
  const items = flags.all === true
    ? queue.items
    : queue.items.filter((i) => i.state !== 'approved' && i.state !== 'cancelled');
  if (flags.json === true) {
    console.log(JSON.stringify({
      version: queue.version,
      maxParallel: queue.maxParallel,
      items: items.map((item) => withNotifyState(item, queue, registry)),
    }, null, 2));
    return;
  }
  const active = queue.items.filter((i) => i.state === 'running').length;
  console.log(`${todosPath(home)} — ${queue.items.length} item(s), slots ${active}/${queue.maxParallel}`);
  if (items.length === 0) {
    console.log('  (nothing to show)');
    return;
  }
  console.log(renderTable(
    ['id', 'state', 'projects', 'name', 'model', 'after', 'worktree', 'verify', 'send', 'notify', 'note'],
    items.map((i) => [
      `#${i.id}`,
      i.state === 'running' && i.needsInput ? 'running (chờ bạn)' : i.state,
      i.projects.join(','),
      i.name,
      // Runner model of the next run.
      resolveRunner(registry, i, queue).model ?? '-',
      i.after.map((n) => `#${n}`).join(' ') || '-',
      i.worktreePath ?? '-',
      i.verify ? `${i.verify.state}${i.verifySlot === undefined ? '' : `@${i.verifySlot}`}` : '-',
      // A follow-up waiting for a slot; the next `todo run` sends it.
      i.pendingSend ? `chờ ${clockOf(i.pendingSend.at)}` : '-',
      // A short marker only; the full error stays in the note column and in list --json.
      notifyMarker(i),
      i.state === 'running' && i.needsInput ? `intec todo ask / reply ${i.id}` : i.error ?? '',
    ]),
  ));
}

/** Local wall-clock HH:MM of a queue timestamp; an unparsable one prints no time at all. */
function clockOf(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toTimeString().slice(0, 5) : '?';
}

/** One table cell: `bỏ` once the queue gave up, `!<attempts>` while it still retries, `-` otherwise. */
function notifyMarker(item: TodoItem): string {
  if (item.notifyGaveUp) return 'bỏ';
  if (item.notifyError) return `!${item.notifyAttempts ?? 1}`;
  return '-';
}

function todoShow(home: string, arg: string | undefined, flags: Record<string, string | boolean>): void {
  if (flags.json === true) {
    todoShowJson(home, arg);
    return;
  }
  const id = parseTodoId(arg, 'usage: intec todo show <id> [--json]');
  const queue = loadTodos(home);
  const { registry } = readRegistry(home);
  for (const line of todoShowLines(requireTodo(queue, id), queue, registry)) console.log(line);
}

function todoAsk(home: string, flags: Record<string, string | boolean>): void {
  const json = flags.json === true;
  const items = todosNeedingInput(home, { log: (line) => console.error(line) });
  if (json) {
    console.log(JSON.stringify({
      items: items.map((i) => ({
        id: i.id, name: i.name, question: i.question ?? null, worktreePath: i.worktreePath, orcaSessionId: i.orcaSessionId,
      })),
    }, null, 2));
    return;
  }
  if (items.length === 0) {
    console.log('không có agent nào đang chờ bạn');
    return;
  }
  for (const i of items) {
    console.log(`#${i.id} ${i.name} — ${i.worktreePath ?? '(no worktree)'}`);
    const question = i.question ?? '(Orca không gửi kèm tin nhắn cuối; đọc bằng: orca agent read orca_session_id:<id>)';
    console.log(question.split('\n').map((line) => `  ${line}`).join('\n'));
    if (i.orcaSessionId) console.log(`  ↳ xem thêm: orca agent read orca_session_id:${i.orcaSessionId} --limit 5`);
    console.log(`  ↳ trả lời: intec todo reply ${i.id} "<câu trả lời>"`);
    console.log('');
  }
}

function todoReply(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const usage = 'usage: intec todo reply <id> <answer> | intec todo reply <id> --text-file <f>|-';
  const id = parseTodoId(args[0], usage);
  const file = optionalFlag(flags, 'text-file');
  const inline = args.slice(1).join(' ');
  if (file && inline.trim()) throw new Error(`give the answer inline or with --text-file, not both\n\n${usage}`);
  const answer = file ? readBriefFile(home, file) : inline;
  if (!answer.trim()) throw new Error(usage);
  const { item, terminal } = replyTodo(home, id, answer);
  console.log(`replied to #${item.id} (${item.name}) via ${terminal}`);
}

function todoSend(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const usage = 'usage: intec todo send <id> <request> | intec todo send <id> --text-file <f>|- [--replace]';
  const id = parseTodoId(args[0], usage);
  const file = optionalFlag(flags, 'text-file');
  const inline = args.slice(1).join(' ');
  if (file && inline.trim()) throw new Error(`give the request inline or with --text-file, not both\n\n${usage}`);
  const request = file ? readBriefFile(home, file) : inline;
  if (!request.trim()) throw new Error(usage);
  const result = sendTodo(home, id, request, { replace: flags.replace === true });
  if (result.via === 'queued') {
    const pending = result.item.pendingSend;
    console.log(`todo #${result.item.id}: ${pending?.reason ?? 'chưa có slot'} — queued, sẽ gửi khi có slot`);
    console.log(`  từ ${pending?.at ?? 'bây giờ'}; gửi lại để thay bằng --replace`);
    console.log(`  lượt todo run kế tiếp gửi nó; xem hàng chờ: intec todo show ${result.item.id}`);
    return;
  }
  let where: string;
  if (result.via === 'terminal') where = `typed into its agent (${result.terminal})`;
  else if (result.via === 'resume') where = `resumed its recorded session in ${result.terminal}`;
  else where = `started a new ${result.item.agent} agent in ${result.item.worktreePath ?? '(no worktree)'}`;
  console.log(`sent to #${result.item.id} (${result.item.name}) — ${where}`);
  console.log(`  state → ${result.item.state}`);
  console.log(`  follow it with: intec todo wait ${result.item.id}`);
}

/** `intec todo notify-test`: proves the notify path works without posting a message. */
function todoNotifyTest(home: string, flags: Record<string, string | boolean>): void {
  const thread = optionalFlag(flags, 'thread');
  if (!thread) throw new Error('usage: intec todo notify-test --thread <chat-thread-id>');
  const probe = probeNotifyThread(home, thread);
  console.log(`thread: ${thread}`);
  console.log(`openmausbot: ${probe.cli ?? '(not found)'}`);
  console.log(`send-id: ${probe.sendId}`);
  if (probe.output) console.log(probe.output.split('\n').map((line) => `  ${line}`).join('\n'));
  if (!probe.ok) {
    console.log('notify: FAILED — nothing was sent');
    process.exitCode = 1;
    return;
  }
  console.log('notify: dry-run ok — nothing was sent');
}

function todoRun(home: string): void {  const report = runQueue(home, { log: (line) => console.log(line) });
  const queue = loadTodos(home);
  for (const id of report.dispatched) {
    const item = queue.items.find((i) => i.id === id);
    if (item) {
      console.log(`  dispatched #${id} → ${item.worktreePath ?? '(no path)'} (${item.agent}${item.branch ? `, ${item.branch}` : ''})`);
    }
  }
  if (report.completed.length) console.log(`  done: ${report.completed.map((n) => `#${n}`).join(', ')}`);
  if (report.blocked.length) console.log(`  blocked: ${report.blocked.map((n) => `#${n}`).join(', ')}`);
  if (report.interrupted.length) {
    console.log(`  interrupted: ${report.interrupted.map((n) => `#${n}`).join(', ')} — check Orca, then retry`);
  }
  console.log(`slots: ${report.active}/${report.maxParallel}`);
}

/** `intec todo timer`: the dispatch schedule the `intec web` runner reads on every pass. */
function todoTimer(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const usage = `usage: intec todo timer <show|set>
  show                  print the dispatch schedule
  set                   [--interval <${TIMER_INTERVAL_MIN}-${TIMER_INTERVAL_MAX}>] [--window <HH:MM-HH:MM>|off]`;
  const [action] = args;
  if (action === 'show') {
    const timer = resolveTimer(loadTodos(home).timer);
    console.log(`file: ${todosPath(home)}`);
    console.log(`interval: ${timer.intervalSeconds}s`);
    console.log(`window: ${timer.window ?? '24/7'}`);
    return;
  }
  if (action !== 'set') throw new Error(usage);
  const rawInterval = optionalFlag(flags, 'interval');
  const rawWindow = optionalFlag(flags, 'window');
  if (rawInterval === null && rawWindow === null) throw new Error(usage);
  const patch: TimerPatch = {};
  if (rawInterval !== null) {
    const intervalSeconds = Number(rawInterval);
    if (!Number.isInteger(intervalSeconds)
      || intervalSeconds < TIMER_INTERVAL_MIN || intervalSeconds > TIMER_INTERVAL_MAX) {
      throw new Error(`--interval must be an integer between ${TIMER_INTERVAL_MIN} and ${TIMER_INTERVAL_MAX} seconds, got "${rawInterval}"`);
    }
    patch.intervalSeconds = intervalSeconds;
  }
  // `off` is the only way to pass an empty value, since an empty flag is a parse error.
  if (rawWindow !== null) patch.window = rawWindow.toLowerCase() === 'off' ? null : rawWindow;
  const timer = resolveTimer(updateQueueSettings(home, { timer: patch }).timer);
  console.log(`timer saved: interval ${timer.intervalSeconds}s, window ${timer.window ?? '24/7'}`);
}

function todoStateChange(home: string, sub: string, arg: string | undefined): void {
  const id = parseTodoId(arg, `usage: intec todo ${sub} <id>`);
  let item: TodoItem;
  if (sub === 'retry') item = retryTodo(home, id, { actor: 'cli' });
  else if (sub === 'cancel') item = cancelTodo(home, id, { actor: 'cli' });
  else item = unblockTodo(home, id, { actor: 'cli' });
  console.log(`${sub}: #${item.id} → ${item.state}`);
  if (sub === 'retry') console.log('  the next run dispatches it when a slot frees');
}

function todoApprove(home: string, arg: string | undefined, flags: Record<string, string | boolean>): void {
  const usage = 'usage: intec todo approve <id> [--force --reason "<text>"]';
  const id = parseTodoId(arg, usage);
  const { item, unlocked } = approveTodo(home, id, {
    force: flags.force === true,
    reason: optionalFlag(flags, 'reason') ?? undefined,
  });
  console.log(`approved #${item.id} (${item.name}) — approved and merged`);
  if (item.ciForceReason) console.log(`  bỏ qua CI (${item.ci?.state ?? 'chưa đọc'}): ${item.ciForceReason}`);
  for (const next of unlocked) console.log(`  unlocked #${next.id} (${next.name}) — ready to dispatch`);
}

/** `intec todo pr`: attach the PR/MR whose CI gates this todo. */
function todoPr(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const usage = 'usage: intec todo pr <id> --url <PR-or-MR-url>';
  const id = parseTodoId(args[0], usage);
  const url = optionalFlag(flags, 'url');
  if (!url) throw new Error(usage);
  const item = attachTodoPr(home, id, url);
  const pr = item.pr;
  if (!pr) return;
  const label = pr.provider === 'gitlab' ? `MR !${pr.number}` : `PR #${pr.number}`;
  console.log(`#${id} gắn ${label} — ${pr.url}`);
  console.log(`  đọc bằng ${pr.provider === 'gitlab' ? 'glab' : 'gh'} trên ${pr.host} (project ${pr.repo})`);
  console.log('  CI: pending — mỗi lượt intec todo run đọc lại; approve/wait chờ CI xanh');
}

/** `intec todo ci`: the stored conclusion, never a provider call. */
function todoCi(home: string, flags: Record<string, string | boolean>, arg: string | undefined): void {
  const id = parseTodoId(arg, 'usage: intec todo ci <id> [--json]');
  const item = requireTodo(loadTodos(home), id);
  const ci = item.ci;
  const doc = {
    state: ci?.state ?? 'none',
    sha: ci?.sha ?? null,
    failed: ci?.failed ?? [],
    provider: item.pr?.provider ?? null,
    reason: ci?.reason ?? null,
    checkedAt: ci?.checkedAt ?? null,
  };
  if (flags.json === true) {
    console.log(JSON.stringify(doc, null, 2));
    return;
  }
  if (!item.pr) {
    console.log(`#${id}: chưa gắn PR/MR — intec todo pr ${id} --url <PR-or-MR-url>`);
    return;
  }
  const label = item.pr.provider === 'gitlab' ? `MR !${item.pr.number}` : `PR #${item.pr.number}`;
  const rounds = item.ciFixRounds ? ` · vòng sửa ${item.ciFixRounds}/${CI_MAX_FIX_ROUNDS}` : '';
  const sha = doc.sha ? ` · sha ${doc.sha.slice(0, 7)}` : '';
  console.log(`#${id} ${label} ${item.pr.url}`);
  console.log(`  CI ${doc.state}${sha}${rounds}`);
  if (doc.reason) console.log(`  lý do: ${doc.reason}`);
  if (doc.failed.length) console.log(`  job lỗi: ${doc.failed.join(', ')}`);
  if (doc.checkedAt) console.log(`  đọc lúc ${doc.checkedAt}`);
}

/** `intec todo close`: the whole close, or the planned argv when `--dry-run` is passed. */
function todoClose(home: string, arg: string | undefined, flags: Record<string, string | boolean>): void {
  const usage = 'usage: intec todo close <id> [--force] [--keep-branch] [--dry-run] [--json]';
  const id = parseTodoId(arg, usage);
  const result = closeTodo(home, id, {
    force: flags.force === true,
    keepBranch: flags['keep-branch'] === true,
    dryRun: flags['dry-run'] === true,
    actor: 'cli',
  });
  const failed = result.failed.length > 0;
  if (flags.json === true) {
    console.log(JSON.stringify({
      id: result.item.id,
      state: result.item.state,
      dryRun: result.dryRun,
      closedAt: result.item.closedAt ?? null,
      removed: result.removed,
      failed: result.failed,
      closed: result.closed,
      unlocked: result.unlocked.map((i) => ({ id: i.id, name: i.name })),
      commands: result.commands,
      error: result.item.error,
    }, null, 2));
    if (failed) process.exitCode = 1;
    return;
  }
  if (result.dryRun) {
    console.log(`close #${result.item.id} (${result.item.name}) — dry run, chưa chạy lệnh nào`);
    if (result.commands.length === 0) console.log('  todo này không còn worktree nào để xoá');
    for (const command of result.commands) console.log(`  orca-ide ${command.join(' ')}`);
    return;
  }
  console.log(`close #${result.item.id} (${result.item.name}) → ${result.item.state}`);
  if (result.commands.length === 0) console.log('  không còn worktree nào để xoá');
  for (const path of result.removed) {
    const outcome = result.closed.find((entry) => entry.path === path)?.branchDeleteOutcome ?? null;
    console.log(`  đã xoá ${path}${outcome ? ` · branch: ${outcome}` : ''}`);
  }
  for (const failure of result.failed) {
    console.log(`  LỖI ${failure.path}: ${failure.error}`);
    if (failure.uncommitted) console.log('    còn thay đổi chưa commit; thêm --force để xoá luôn phần việc đó');
  }
  for (const next of result.unlocked) console.log(`  unlocked #${next.id} (${next.name}) — ready to dispatch`);
  if (failed) process.exitCode = 1;
}

/** Exit codes `todo wait` returns, so a coordinator can branch without parsing output. */
export const WAIT_EXIT_CODES: Record<WaitOutcome, number> = { done: 0, failed: 2, timeout: 3, 'needs-input': 4 };

function secondsFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const value = optionalFlag(flags, key);
  if (value === null) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`--${key} expects seconds (>= 0), got "${value}"`);
  return seconds * 1000;
}

async function todoWait(home: string, flags: Record<string, string | boolean>, args: string[]): Promise<void> {
  const usage = 'usage: intec todo wait <id[,id]> [--timeout <s>] [--interval <s>] [--json]';
  const ids = args.flatMap((a) => a.split(',')).map((s) => s.trim()).filter(Boolean).map((s) => parseTodoId(s, usage));
  if (ids.length === 0) throw new Error(usage);
  const json = flags.json === true;
  const timeoutMs = secondsFlag(flags, 'timeout');
  const intervalMs = secondsFlag(flags, 'interval');
  const result = await waitForTodos(home, ids, {
    timeoutMs,
    intervalMs,
    ignoreInput: flags['ignore-input'] === true,
    // JSON mode prints one document at the end; progress goes to stderr so stdout stays parseable.
    log: (line) => (json ? console.error(line) : console.log(line)),
    onChange: json ? undefined : (item, previous) => {
      const note = item.error ? ` — ${item.error}` : '';
      console.log(`#${item.id} ${item.name}: ${previous ? `${previous} → ` : ''}${item.state}${note}`);
    },
  });
  if (json) {
    console.log(JSON.stringify({
      outcome: result.outcome,
      items: result.items.map((i) => ({
        id: i.id, name: i.name, state: i.state, error: i.error, worktreePath: i.worktreePath, branch: i.branch,
        needsInput: i.needsInput === true, question: i.question ?? null,
      })),
    }, null, 2));
  } else if (result.outcome === 'done') {
    console.log(`done: ${result.items.map((i) => `#${i.id}`).join(', ')}`);
  } else if (result.outcome === 'failed') {
    const bad = result.items.filter((i) => !WAIT_SUCCESS_STATES.includes(i.state));
    console.log(`ended without success: ${bad.map((i) => `#${i.id} ${i.state}`).join(', ')}`);
  } else if (result.outcome === 'needs-input') {
    const waiting = result.items.filter((i) => i.state === 'running' && i.needsInput);
    console.log(`waiting for you: ${waiting.map((i) => `#${i.id}`).join(', ')} — read with: intec todo ask, answer with: intec todo reply <id> "<answer>"`);
  } else {
    console.log(`timed out: ${result.items.map((i) => `#${i.id} ${i.state}`).join(', ')}`);
  }
  process.exitCode = WAIT_EXIT_CODES[result.outcome];
}

/** Thin CLI dispatcher for `intec preview <plan|rotate-auth>`. */
export function preview(home: string, flags: Record<string, string | boolean>, positional: string[]): void {
  previewCommand(home, flags, positional);
}

/** Queue commands are per-machine and work from any directory, like `project`. */
export function todo(home: string, flags: Record<string, string | boolean>, positional: string[]): void | Promise<void> {
  const [sub, arg] = positional;
  switch (sub) {
    case 'add':
      todoAdd(home, flags);
      return;
    case 'list':
      todoList(home, flags);
      return;
    case 'ask':
      todoAsk(home, flags);
      return;
    case 'show':
      todoShow(home, arg, flags);
      return;
    case 'review':
      // Named on purpose: a script calling the removed command gets told why, not the usage text.
      throw new Error('intec todo review không còn tồn tại: intec đã bỏ review hai phiên — '
        + 'worker tự review bằng skill của nó rồi mở PR; xem tiến độ bằng intec todo show <id>');
    case 'reply':
      todoReply(home, flags, positional.slice(1));
      return;
    case 'send':
      todoSend(home, flags, positional.slice(1));
      return;
    case 'run':
      todoRun(home);
      return;
    case 'timer':
      todoTimer(home, flags, positional.slice(1));
      return;
    case 'notify-test':
      todoNotifyTest(home, flags);
      return;
    case 'verify':
      todoVerify(home, arg, flags);
      return;
    case 'test':
      return todoTestCommand(home, arg, flags);
    case 'preview-step':
      return todoPreviewStepCommand(home, arg, flags);
    case 'queue':
      todoQueueCommand(home, flags, positional.slice(1));
      return;
    case 'stack':
      todoStack(home, flags, positional.slice(1));
      return;
    case 'retry':
    case 'cancel':
    case 'unblock':
      todoStateChange(home, sub, arg);
      return;
    case 'approve':
      todoApprove(home, arg, flags);
      return;
    case 'pr':
      todoPr(home, flags, positional.slice(1));
      return;
    case 'ci':
      todoCi(home, flags, arg);
      return;
    case 'close':
      todoClose(home, arg, flags);
      return;
    case 'wait':
      return todoWait(home, flags, positional.slice(1));
    default:
      throw new Error(TODO_USAGE);
  }
}
