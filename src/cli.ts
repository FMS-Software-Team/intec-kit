#!/usr/bin/env node
import os from 'node:os';
import { parseArgs } from './args.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { locateKit } from './paths.js';
import * as commands from './commands.js';

const USAGE = `intec — sync the intec-kit into agent harnesses

usage: intec <command> [options]

commands:
  setup                 wizard một lần: kit, dự án, model/effort, mật khẩu web, web service
  init                  detect agent harnesses on this machine, write intec.config.json
  list                  list resources declared in kit.manifest.json
  status                show per-agent install state (applied/outdated/missing/local-modified)
  install               apply the kit into detected agents
  update                package: npm install the latest release, then install;
                        checkout: git pull --ff-only, then install
  remove <name>         drop a resource from the manifest and from agents
  new <name>            scaffold a new skill and register it in the manifest
  project list          list projects in ~/.config/intec/projects.yaml (works from any dir)
  project add <name>    register a project: --cwd <path> [--role dev]
  project set <name>    set per-project model config: [--agent <id>] [--model <id>] [--effort <level>]
                        [--review-agent <id>] [--review-model <id>] [--review-effort <level>]
                        [--unset <field,...>] [--dry-run]
  project remove <name> drop a project from the registry
  project resolve <a,b> map projects to absolute cwd + Orca repo id (--json)
  todo add              queue a settled brief (--brief-file <f>|- --project a[,b] [--after 1,2]
                        [--notify-thread <chat-thread-id>] [--review] [--verify] [--now]);
                        model/effort come from projects.yaml (runner:/review:) + defaults
  todo list             queued work (--json, --all)
  todo show <id>        one todo as a tree: state, branch, worktree and its review mail [--json]
  todo review <id>      run the two-session review now: one reviewer beside the worker in the
                        same worktree, exchanging mail until both agree (--review-timeout <giây>,
                        --attempt <n> to claim the attempt a detached child was spawned for)
  todo ask              running agents waiting for you, with their question (--json)
  todo reply <id>       answer a waiting agent in its terminal (--text-file <f>|-)
  todo send <id>        hand more work to a done/failed worker and run it again (--text-file <f>|-)
  todo run              one pass: fill free slots by dispatching queued work via Orca, then run
                        each finished todo's declared verify commands; an enabled review is
                        claimed and spawned detached, so the pass returns immediately
  todo verify <id>      run the project's up/health/seed/test/down in the worker's worktree and
                        record verify.state (passed/failed/blocked/queued); --dry-run prints the
                        plan without running anything
  todo test <id>        run QA smoke probe + AI tester on a preview stack
  todo preview-step <id> run a single preview phase (linting|building|testing)
  todo queue <cmd>      pause | resume [--project <name>] | priority <id> <n>
  todo stack list       preview + QA stacks and containers that look like forgotten stacks; read only
  todo stack reap       dry run: print the stacks the reaper would remove (--apply, --preview, --qa)
  preview plan <repo>   inspect a repo and plan preview onboarding (--apply, --json)
  preview rotate-auth   rotate 0600 preview basic auth password and reload proxy
  preview probe <proj>  real read-only Mongo probe from the preview network (--todo <id>, --json)
  preview pilot-report <proj>  IK-26 measurements + threshold advice (--out <file>, --json)
  todo notify-test      check the notify setup without sending: --thread <id> runs
                        openmausbot send --dry-run and prints the CLI and send id
  todo retry|cancel|approve|unblock <id>   move one todo to another state
  todo wait <id[,id]>   block until todos finish (exit 0 done, 2 failed/cancelled/blocked, 3 timeout)
  todo timer show       print the dispatch schedule: seconds between passes and the run window
  todo timer set        [--interval <30-900>] [--window <HH:MM-HH:MM>|off]; off/blank = 24/7
  mcp                   MCP server (stdio) cho agent: project/todo list, show, ask, add, reply, send, cancel
  mcp token create      tạo token cho MCP qua HTTP (POST /mcp của intec web): --label <tên>
  mcp token list|revoke <id>   xem hoặc thu hồi token (web cũng có mục Cài đặt > MCP)
  web                   dashboard for projects, todos and running pi tasks
  web start|stop|status|restart|logs   run it in the background and control that process
  web passwd            set/change the dashboard password (TTY or --password-stdin)
  web service install|uninstall|status cài service tự khởi động (systemd/Task Scheduler)

options:
  --agent pi,omp,...    limit to these agents (project set: runner.agent)
  --skill a,b           limit to these resources (dest names)
  --type skill|agent|rule   resource type for 'new' (default skill)
  --dry-run             show what would change without writing
  --force               overwrite locally-modified destinations
  --no-pull             update: skip git pull
  --home <dir>          use a different home dir (testing)
  --json                project list/resolve, todo list: machine-readable output
  --brief-file <f>|-    todo add: handoff brief path, or '-' for stdin
  --text-file <f>|-     todo reply/send: text path, or '-' for stdin
  --project a,b         todo add: project aliases; the first one hosts the agent
  --model <id>          setup: default agent model id (todo add không nhận cờ này)
  --effort <level>      setup: default agent reasoning effort (todo add không nhận cờ này)
  --name <name>         todo add: worktree name (default: slug from the brief objective)
  --after 1,2           todo add: wait until these todos are approved
  --notify-thread <id>  todo add: report done/failed/questions to this openmausbot chat thread
  --review              todo add: review the result with a second session before approving
  --review-rounds <n>   todo add: most review rounds to run (1-10, default 4)
  --review-agent <id>   todo add: agent for the reviewer (default: project review.agent)
  --review-model <id>   project set: review.model; todo add rejects it (khai trong projects.yaml)
  --review-effort <level>  project set: review.effort; todo add rejects it (khai trong projects.yaml)
  --unset <field,...>   project set: clear fields, e.g. model,review.effort
  --attempt <n>         todo review: claim the attempt a detached child was spawned for
  --review-timeout <giây>  todo review: ceiling of one review turn in seconds (60-7200, default 1800
                        or defaults.review.turnTimeoutSeconds)
  --label <tên>         mcp token create: nhãn để nhận ra token
  --thread <id>         todo notify-test: chat thread id to dry-run against
  --now                 todo add: xét trước hàng đợi (vẫn tôn trọng maxParallel và capacity)
  --verify              todo add: chạy verify của dự án sau khi worker xong (chỉ ghi chú khi
                        dự án chưa khai verify: trong projects.yaml)
  --apply               todo stack reap: xoá thật các container có nhãn intec.qa=1
  --all                 todo list: include approved and cancelled
  --timeout <s>         todo wait: give up after this many seconds (default: no limit)
  --interval <s>        todo wait: seconds between checks (default 15);
                        todo timer set: dispatch interval 30-900 seconds
  --window <HH:MM-HH:MM>|off   todo timer set: local-time run window; off = 24/7
  --yes                 setup: never ask; fail with the list of flags a non-interactive run needs
  --reconfigure         setup: ask every step again, including the ones already done
  --project <name>=<path>   setup: register a project (repeatable)
  --port <n>            web: listen port (default 4317; the command refuses to pick another)
  --host <addr>         web: bind address (default 127.0.0.1; 0.0.0.0 opens the LAN)
  --public-host <authority>  web: public host behind a tunnel (repeatable; e.g. intec.example.com)
  --password-stdin      web passwd: read the password from stdin instead of the TTY
  --lines <n>           web logs: how many trailing lines (default 50)
  --follow              web logs: keep printing appended lines
`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { cmd, positional, flags, repeated } = parseArgs(argv);
  if (!cmd || cmd === 'help' || flags.help === true) {
    console.log(USAGE);
    process.exit(cmd ? 0 : 1);
  }

  const home = typeof flags.home === 'string' ? flags.home : os.homedir();
  // Per-machine registries and queues work from any dir, so they never need the kit root.
  if (cmd === 'project') return commands.project(home, flags, positional);
  if (cmd === 'todo') {
    await commands.todo(home, flags, positional);
    return;
  }
  if (cmd === 'mcp') {
    const mcpHome = typeof flags.home === 'string' ? flags.home : undefined;
    if (positional[0] === 'token') return (await import('./commands/mcp.js')).mcpToken(home, flags, positional.slice(1));
    const { serveMcp, spawnCli } = await import('./mcp.js');
    return serveMcp(spawnCli(mcpHome));
  }
  if (cmd === 'preview') return commands.preview(home, flags, positional);
  // The dashboard is per-machine like `project`/`todo`; it only needs its built frontend.
  if (cmd === 'web') {
    await commands.web(home, flags, positional, repeated);
    return;
  }
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const kit = locateKit(process.cwd(), packageRoot);
  const ctx = { kitRoot: kit.root, bundled: kit.bundled, home };

  switch (cmd) {
    case 'init': return commands.init(ctx);
    case 'setup': return commands.setup(ctx, flags, repeated);
    case 'list': return commands.list(ctx);
    case 'status': return commands.status(ctx, flags);
    case 'install': return commands.install(ctx, flags);
    case 'update': return commands.update(ctx, flags);
    case 'remove': return commands.remove(ctx, flags, positional);
    case 'new': return commands.newSkill(ctx, flags, positional);
    default:
      console.error(`unknown command "${cmd}"\n\n${USAGE}`);
      process.exit(1);
  }
}

void main().catch((e: unknown) => {
  console.error(`intec: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
