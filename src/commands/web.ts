/** `intec web`: the dashboard in the foreground or as a service. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveOrcaExecutable, resolvePiExecutable } from '../projects.js';
import {
  DEFAULT_HOST, DEFAULT_PORT, modeFromEnv, startWebServer, type Log, type WebServerHandle,
} from '../dashboard/server.js';
import { assertPublicHosts } from '../dashboard/authority.js';
import { loadAuth, promptNewPassword, setPassword, webConfigPath } from '../dashboard/auth.js';
import {
  START_TIMEOUT_MS, STOP_TIMEOUT_MS, clearWebState, daemonStatus, displayHost, fetchHealth, followLog,
  isLoopback, pidAlive, readLog, readWebState, startDetached, stopDetached, waitForStopped, webLockPath,
  webLogPath, webStatePath, type WebState,
} from '../dashboard/daemon.js';
import {
  installService, refreshService, runServiceCommand, serviceContext, serviceInstalled, servicePlan,
  serviceStatus, uninstallService, type CommandRunner, type ServicePlan,
} from '../dashboard/service.js';
import { acquireFileLock } from '../flock.js';

const WEB_USAGE = `usage: intec web [command] [options]

commands:
  (không có)            chạy foreground trên 127.0.0.1:4317
  start                 chạy nền; trả về khi /healthz đã trả 200
  stop                  dừng tiến trình nền (control endpoint, fallback SIGTERM)
  status                xem tiến trình nền còn sống và /healthz
  restart               stop rồi start
  logs                  in log nền (--lines <n>, --follow)
  passwd                đặt/đổi mật khẩu (TTY không echo, hoặc --password-stdin)
  service install       cài service tự khởi động (systemd/Task Scheduler)
  service uninstall     gỡ service
  service status        trạng thái service đã cài

options:
  --port <n>        cổng (mặc định 4317; không tự đổi khi bận)
  --host <addr>     địa chỉ bind (mặc định 127.0.0.1; 0.0.0.0 để mở LAN)
  --public-host <authority>  tên miền công khai đứng sau tunnel/proxy (v.d. intec.example.com; lặp lại được)
  --password-stdin  passwd: đọc mật khẩu từ stdin thay vì TTY
  --lines <n>       logs: số dòng cuối (mặc định 50)
  --follow          logs: theo dõi tiếp sau khi in
  --dry-run         service: chỉ in file và lệnh, không ghi, không gọi service manager`;

function webPort(flags: Record<string, string | boolean>): number {
  const raw = typeof flags.port === 'string' ? flags.port.trim() : '';
  if (raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${WEB_USAGE}\n--port phải là số nguyên 1..65535, nhận "${raw}"`);
  }
  return port;
}

function webHost(flags: Record<string, string | boolean>): string {
  const raw = typeof flags.host === 'string' ? flags.host.trim() : '';
  return raw === '' ? DEFAULT_HOST : raw;
}

/** Every `--public-host` value, in order and canonicalized; a bad one stops the command here. */
function webPublicHosts(flags: Record<string, string | boolean>, repeated: Record<string, string[]>): string[] {
  const raw = repeated['public-host']
    ?? (typeof flags['public-host'] === 'string' ? [flags['public-host']] : []);
  return assertPublicHosts(raw);
}

/** `restart` keeps the hosts it already had when the new call names none. */
export function resolveRestartPublicHosts(requested: string[], previous: string[] | undefined): string[] {
  return requested.length > 0 ? requested : previous ?? [];
}

/**
 * The installed unit already carries the allowlist, so a flag that would change it has to go
 * through `service install` instead of being silently dropped.
 */
export function refusePublicHostChange(command: string, installed: boolean, publicHosts: string[]): void {
  if (!installed || publicHosts.length === 0) return;
  const flags = publicHosts.map((host) => `--public-host ${host}`).join(' ');
  throw new Error(
    `service đã cài nên danh sách public host nằm trong file service: chạy \`intec web service install ${flags}\` để ghi danh sách mới, rồi \`intec web restart\` (không dùng ${command} --public-host)`,
  );
}

function cliEntryPath(): string {
  // This module lives in dist/commands/, one level below the CLI entry.
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');
}

/** A LAN bind is plain HTTP; say so before someone types a password into it. */
function warnCleartext(host: string): void {
  if (isLoopback(host)) return;
  console.warn(`cảnh báo: ${host} không phải loopback — dashboard chạy HTTP không mã hoá, người trong mạng có thể đọc traffic và trang đăng nhập. Chỉ dùng khi mạng tin cậy.`);
}

function printWebBanner(
  home: string,
  state: { port: number; host: string; publicHosts?: string[] },
  mode: string,
): void {
  console.log(`intec web — ${home}`);
  console.log(`  listening on http://${displayHost(state.host)}:${state.port}/ (${mode})`);
  for (const host of state.publicHosts ?? []) console.log(`  công khai: https://${host}/`);
  console.log('  mật khẩu: đã đặt (`intec web passwd` để đổi, thu hồi mọi phiên cũ)');
  warnCleartext(state.host);
}

/** Both a terminal Ctrl+C and the control endpoint funnel into the same close(). */
function wireStopSignals(server: WebServerHandle): void {
  const stop = (): void => {
    console.log('\nstopping intec web');
    void server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

/** The foreground mode every launcher (terminal, detached child, service unit) ends up in. */
async function webForeground(home: string, port: number, host: string, publicHosts: string[] = []): Promise<void> {
  if (!loadAuth(home)) {
    throw new Error('intec web cần mật khẩu kể cả trên loopback; chạy `intec web passwd` trước');
  }
  const webRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const release = acquireFileLock(webLockPath(home), {
    stealIfDead: true,
    label: 'intec web',
    hint: 'nếu service đang bật, dùng `intec web stop` hoặc `intec web service uninstall`',
  });
  try {
    const server = await startWebServer({
      home, port, host, webRoot, mode: modeFromEnv(), log: (line) => console.log(line), todoRunner: {}, publicHosts,
    });
    printWebBanner(home, server.state, server.state.mode);
    if (serviceInstalled(home)) {
      console.log('  service đã cài: start/stop/status đi qua service manager');
    }
    console.log('  Ctrl+C để dừng');
    wireStopSignals(server);
    // The control endpoint closes the server too, so wait on the close, not on a signal.
    await server.closed;
  } finally {
    release();
  }
}

export function serviceContextFor(home: string, port: number, host: string, publicHosts: string[] = []) {
  // The service environment often lacks ~/.local/bin, so pin the Orca CLI when we can find it.
  return serviceContext({ home, cli: cliEntryPath(), port, host, publicHosts, orca: resolveOrcaExecutable(), pi: resolvePiExecutable() });
}

/**
 * An upgrade can add a directive to the installed unit (`KillMode=process`). Patch it before the
 * next stop or start so the change reaches machines that installed an older unit. The context only
 * locates the artifact and its reload command: the file keeps the port, host and public hosts it
 * was installed with, which a flagless `intec web restart` could not reproduce.
 */
function refreshServiceUnit(home: string, port: number, host: string, log: Log, runService?: CommandRunner): void {
  if (!serviceInstalled(home)) return;
  const result = refreshService({ context: serviceContextFor(home, port, host), run: runService });
  if (result.updated.length === 0) return;
  log(`đã cập nhật ${result.updated.join(', ')}${result.reloaded ? ' và nạp lại service manager' : ''}`);
}

function printServicePlan(plan: ServicePlan, dryRun: boolean, removed = false): void {
  for (const artifact of plan.artifacts) {
    console.log(`# ${artifact.path}${removed ? ' (sẽ xoá)' : ''}`);
    if (!removed) console.log(artifact.content.trimEnd());
  }
  const commands = removed ? plan.uninstall : plan.install;
  for (const command of commands) {
    console.log(`# ${dryRun ? 'sẽ chạy' : 'chạy'}: ${command.command} ${command.args.join(' ')}`);
  }
  for (const line of plan.limitations) console.log(`# lưu ý: ${line}`);
}

/** Installed service becomes the only way to start or stop the server. */
interface ServiceWait {
  /** Set when the health reply came from the recorded pid. */
  state: WebState | null;
  healthy: boolean;
}

async function waitForState(home: string, timeoutMs: number, port: number, host: string): Promise<ServiceWait> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = readWebState(home);
    if (state && pidAlive(state.pid) && (await fetchHealth(state.port, state.host)).ok) {
      return { state, healthy: true };
    }
    if ((await fetchHealth(port, host)).ok) return { state: readWebState(home), healthy: true };
    if (Date.now() >= deadline) return { state, healthy: false };
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function stopViaService(home: string, port: number, host: string, log: Log, runService?: CommandRunner): void {
  const plan = servicePlan(serviceContextFor(home, port, host));
  for (const command of plan.stop) runServiceCommand(command, runService);
  log(`đã gửi lệnh stop tới ${plan.kind}`);
}

async function webStart(
  home: string,
  port: number,
  host: string,
  log: Log,
  publicHosts: string[] = [],
  runService?: CommandRunner,
): Promise<void> {
  if (serviceInstalled(home)) {
    // The installed unit already carries the authority list; `web()` refuses a CLI flag before
    // this point, so a restart never stops the service and then refuses to start it again.
    refreshServiceUnit(home, port, host, log, runService);
    const plan = servicePlan(serviceContextFor(home, port, host));
    runServiceCommand(plan.start[0], runService);
    const waited = await waitForState(home, START_TIMEOUT_MS, port, host);
    if (!waited.healthy) {
      throw new Error(`service đã start nhưng /healthz chưa trả 200 sau ${START_TIMEOUT_MS}ms; xem \`intec web logs\`${plan.platform === 'linux' ? ' hoặc journalctl --user -u intec-web' : ''}`);
    }
    const where = waited.state ? `${displayHost(waited.state.host)}:${waited.state.port}` : `${displayHost(host)}:${port}`;
    log(`intec web đã chạy qua ${plan.kind}: ${waited.state ? `pid ${waited.state.pid} — ` : ''}http://${where}/`);
    for (const authority of waited.state?.publicHosts ?? []) log(`  công khai: https://${authority}/`);
    return;
  }
  const result = await startDetached({ home, port, host, publicHosts, log });
  log(`intec web đã chạy nền: pid ${result.state.pid} — ${result.url}`);
  for (const authority of result.state.publicHosts ?? []) log(`  công khai: https://${authority}/`);
  log(`  log: ${result.state.logPath}`);
  log('  dừng: intec web stop');
  warnCleartext(result.state.host);
}

async function webStop(
  home: string,
  port: number,
  host: string,
  log: Log,
  runService?: CommandRunner,
): Promise<void> {
  if (serviceInstalled(home)) {
    stopViaService(home, port, host, log, runService);
    const state = readWebState(home);
    if (state) {
      const stopped = await waitForStopped(state, STOP_TIMEOUT_MS);
      if (!stopped) throw new Error(`service đã stop nhưng pid ${state.pid} vẫn còn; xem \`intec web status\``);
      clearWebState(home, state.pid);
    }
    log('intec web đã dừng (qua service manager)');
    return;
  }
  const result = await stopDetached({ home, log });
  if (result.method === 'none' && !result.state) {
    log(`không có intec web nào đang chạy (không có ${webStatePath(home)})`);
    return;
  }
  if (!result.stopped) {
    throw new Error(`không dừng được pid ${result.state?.pid ?? '?'} — kiểm tra bằng \`intec web status\``);
  }
  log(result.method === 'control'
    ? `intec web đã dừng (pid ${result.state?.pid ?? '?'}, control endpoint)`
    : `intec web đã dừng (pid ${result.state?.pid ?? '?'}, tín hiệu)`);
}

async function webStatus(home: string, port: number, host: string): Promise<void> {
  if (serviceInstalled(home)) {
    const status = serviceStatus({ context: serviceContextFor(home, port, host) });
    console.log(`service: ${status.plan.kind} — ${status.detail}`);
    console.log(`  file: ${status.plan.artifacts.map((artifact) => artifact.path).join(', ')}`);
  }
  const daemon = await daemonStatus(home);
  if (!daemon.state) {
    console.log(`intec web: ${daemon.detail}`);
    return;
  }
  console.log(`intec web: ${daemon.detail}`);
  console.log(`  pid ${daemon.state.pid}, http://${displayHost(daemon.state.host)}:${daemon.state.port}/ (${daemon.state.mode})`);
  for (const authority of daemon.state.publicHosts ?? []) console.log(`  công khai: https://${authority}/`);
  console.log(`  log: ${daemon.state.logPath}`);
}

function webLogs(home: string, flags: Record<string, string | boolean>): void {
  const raw = typeof flags.lines === 'string' ? flags.lines.trim() : '';
  const lines = raw === '' ? 50 : Number(raw);
  if (!Number.isInteger(lines) || lines <= 0) throw new Error(`--lines phải là số nguyên dương, nhận "${raw}"`);
  const file = webLogPath(home);
  console.log(readLog(home, lines, file));
  if (flags.follow !== true) return;
  const stop = followLog(file, (chunk) => process.stdout.write(chunk));
  process.once('SIGINT', () => {
    stop();
    process.exit(0);
  });
}

async function webPasswd(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const password = await promptNewPassword(flags['password-stdin'] === true);
  setPassword(home, password);
  console.log(`đã đặt mật khẩu trong ${webConfigPath(home)} (chỉ user đọc được)`);
  console.log('mọi phiên đăng nhập cũ đã bị thu hồi; server đang chạy áp dụng ngay');
}

async function webService(
  home: string,
  flags: Record<string, string | boolean>,
  action: string | undefined,
  repeated: Record<string, string[]> = {},
): Promise<void> {
  const port = webPort(flags);
  const host = webHost(flags);
  const publicHosts = webPublicHosts(flags, repeated);
  const dryRun = flags['dry-run'] === true;
  const log: Log = (line) => console.log(line);
  if (action === 'install') {
    // Rendering the unit is a preview; only a real install needs the password the server will ask for.
    if (!dryRun && !loadAuth(home)) {
      throw new Error('chưa đặt mật khẩu; chạy `intec web passwd` trước khi cài service');
    }
    const result = installService({ context: serviceContextFor(home, port, host, publicHosts), dryRun, log });
    printServicePlan(result.plan, dryRun);
    if (!dryRun) {
      console.log(`đã ghi ${result.artifacts.map((artifact) => artifact.path).join(', ')}`);
      if (result.activated) console.log(`đã bật service ${result.plan.kind} (${result.plan.label})`);
      else console.log(`chưa bật service: ${result.skipped ?? 'không rõ lý do'}`);
    }
    return;
  }
  if (action === 'uninstall') {
    const result = uninstallService({ context: serviceContextFor(home, port, host, publicHosts), dryRun, log });
    printServicePlan(result.plan, dryRun, true);
    if (!dryRun) {
      console.log(result.existed ? 'đã gỡ service và xoá file cấu hình' : 'service chưa được cài');
    }
    return;
  }
  if (action === 'status') {
    const status = serviceStatus({ context: serviceContextFor(home, port, host, publicHosts) });
    console.log(`${status.plan.kind} (${status.plan.label}): ${status.detail}`);
    console.log(status.installed ? `  file: ${status.plan.artifacts.map((artifact) => artifact.path).join(', ')}` : '  (chưa cài)');
    for (const authority of publicHosts) console.log(`  công khai: https://${authority}/`);
    for (const line of status.plan.limitations) console.log(`  lưu ý: ${line}`);
    return;
  }
  throw new Error(WEB_USAGE);
}

/** Test seam: a test can watch the service manager calls without touching the machine. */
export interface WebRunOptions {
  runService?: CommandRunner;
}

/**
 * `intec web` in the foreground, plus the per-machine lifecycle commands around it.
 * Every command works from any directory and only touches `--home`.
 */
export async function web(
  home: string,
  flags: Record<string, string | boolean>,
  positional: string[] = [],
  repeated: Record<string, string[]> = {},
  runOptions: WebRunOptions = {},
): Promise<void> {
  const [sub, action] = positional;
  const log: Log = (line) => console.log(line);
  const publicHosts = webPublicHosts(flags, repeated);
  const installed = serviceInstalled(home);
  switch (sub) {
    case undefined:
      await webForeground(home, webPort(flags), webHost(flags), publicHosts);
      return;
    case 'start':
      refusePublicHostChange('intec web start', installed, publicHosts);
      await webStart(home, webPort(flags), webHost(flags), log, publicHosts, runOptions.runService);
      return;
    case 'stop':
      await webStop(home, webPort(flags), webHost(flags), log, runOptions.runService);
      return;
    case 'status':
      await webStatus(home, webPort(flags), webHost(flags));
      return;
    case 'restart': {
      // Refuse before stopping anything: a rejected flag must never leave the service down.
      refusePublicHostChange('intec web restart', installed, publicHosts);
      // An installed unit already carries its authorities; only a detached restart has to read
      // them back from the state file, and it must do so before the stop clears that file.
      const previous = installed ? [] : readWebState(home)?.publicHosts;
      // Patch the installed unit before stopping: the stop is what kills children, so it must
      // already run under the new `KillMode=process` rather than the one loaded from the old file.
      refreshServiceUnit(home, webPort(flags), webHost(flags), log, runOptions.runService);
      await webStop(home, webPort(flags), webHost(flags), log, runOptions.runService);
      await webStart(home, webPort(flags), webHost(flags), log, resolveRestartPublicHosts(publicHosts, previous), runOptions.runService);
      return;
    }
    case 'logs':
      webLogs(home, flags);
      return;
    case 'passwd':
      await webPasswd(home, flags);
      return;
    case 'service':
      await webService(home, flags, action, repeated);
      return;
    default:
      throw new Error(WEB_USAGE);
  }
}
