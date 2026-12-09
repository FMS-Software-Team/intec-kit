import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { intecStateDir, webLogPath } from './daemon.js';

/**
 * One installed service per platform, always running `intec web` in the foreground.
 * The three managers differ in what they can promise, so the plan states that explicitly.
 */

export type ServicePlatform = 'linux' | 'darwin' | 'win32';
export type ServiceKind = 'systemd' | 'launchd' | 'schtasks';

export interface ServiceContext {
  home: string;
  node: string;
  cli: string;
  port: number;
  host: string;
  /** Public authorities a tunnel forwards for; rendered into the unit so they survive a restart. */
  publicHosts?: string[];
  logPath: string;
  /** Absolute Orca CLI, pinned because a service PATH often lacks ~/.local/bin. */
  orca?: string | null;
  /** Absolute pi CLI, pinned because a service PATH often lacks ~/.bun/bin. */
  pi?: string | null;
  /** Windows account the task runs as; ignored by systemd and launchd. */
  user?: string;
}

export interface ServiceArtifact {
  path: string;
  content: string;
  /** `schtasks /xml` wants UTF-16; the other managers read UTF-8. */
  encoding?: 'utf-8' | 'utf16le';
}

export interface ServiceCommand {
  command: string;
  args: string[];
}

export interface ServicePlan {
  platform: ServicePlatform;
  kind: ServiceKind;
  label: string;
  artifacts: ServiceArtifact[];
  install: ServiceCommand[];
  uninstall: ServiceCommand[];
  start: ServiceCommand[];
  stop: ServiceCommand[];
  status: ServiceCommand[];
  /** Re-read the installed file after it changed; empty when the manager has no such step. */
  reload: ServiceCommand[];
  /** What this platform cannot do, in the words an operator needs. */
  limitations: string[];
}

export const LINUX_UNIT = 'intec-web.service';
export const LAUNCHD_LABEL = 'io.intec.web';
export const WINDOWS_TASK = 'intec web';

export function normalizePlatform(platform: NodeJS.Platform = process.platform): ServicePlatform {
  if (platform === 'darwin' || platform === 'win32') return platform;
  return 'linux';
}

/** Non-loopback binds reach the network, so the unit must say so out loud. */
export function serviceContext(options: {
  home: string;
  node?: string;
  cli: string;
  port: number;
  host: string;
  user?: string;
  publicHosts?: string[];
  orca?: string | null;
  pi?: string | null;
}): ServiceContext {
  return {
    home: options.home,
    node: options.node ?? process.execPath,
    cli: options.cli,
    port: options.port,
    host: options.host,
    publicHosts: options.publicHosts,
    logPath: webLogPath(options.home),
    orca: options.orca ?? null,
    pi: options.pi ?? null,
    user: options.user ?? windowsUser(),
  };
}

function windowsUser(): string {
  const name = process.env.USERNAME ?? safeUserName();
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${name}` : name;
}

function safeUserName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return 'user';
  }
}

export function serviceArtifactPath(home: string, platform: NodeJS.Platform = process.platform): string {
  switch (normalizePlatform(platform)) {
    case 'darwin':
      return path.join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    case 'win32':
      return path.join(intecStateDir(home), 'intec-web-task.xml');
    default:
      return path.join(home, '.config', 'systemd', 'user', LINUX_UNIT);
  }
}

/** Container image and quoting rules differ per manager, so each renders its own text. */
export function quoteSystemd(value: string): string {
  return /[\s"'\\]/.test(value) ? `"${value.replace(/(["\\])/g, '\\$1')}"` : value;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function webArgs(ctx: ServiceContext): string[] {
  const args = ['web', '--port', String(ctx.port), '--host', ctx.host];
  for (const authority of ctx.publicHosts ?? []) args.push('--public-host', authority);
  if (path.resolve(ctx.home) !== path.resolve(os.homedir())) args.push('--home', ctx.home);
  return args;
}

export function renderSystemdUnit(ctx: ServiceContext): string {
  const exec = [quoteSystemd(ctx.node), quoteSystemd(ctx.cli), ...webArgs(ctx).map(quoteSystemd)].join(' ');
  return [
    '[Unit]',
    'Description=intec web dashboard',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'Environment=INTEC_WEB_MODE=service',
    ...(ctx.orca ? [`Environment=${quoteSystemd(`ORCA_CLI_COMMAND=${ctx.orca}`)}`] : []),
    ...(ctx.pi ? [`Environment=${quoteSystemd(`INTEC_PI_COMMAND=${ctx.pi}`)}`] : []),
    `ExecStart=${exec}`,
    'Restart=on-failure',
    'RestartSec=5',
    // systemd's default `control-group` kills every child on stop, including a review child
    // running in the same cgroup; stopping the dashboard must not end that review.
    'KillMode=process',
    `StandardOutput=append:${ctx.logPath}`,
    `StandardError=append:${ctx.logPath}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function renderLaunchAgent(ctx: ServiceContext): string {
  const program = [ctx.node, ctx.cli, ...webArgs(ctx)]
    .map((value) => `    <string>${xmlEscape(value)}</string>`)
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>`,
    `  <string>${LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    program,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>INTEC_WEB_MODE</key>',
    '    <string>service</string>',
    ...(ctx.orca
      ? ['    <key>ORCA_CLI_COMMAND</key>', `    <string>${xmlEscape(ctx.orca)}</string>`]
      : []),
    ...(ctx.pi
      ? ['    <key>INTEC_PI_COMMAND</key>', `    <string>${xmlEscape(ctx.pi)}</string>`]
      : []),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    `  <key>StandardOutPath</key>`,
    `  <string>${xmlEscape(ctx.logPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${xmlEscape(ctx.logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function renderWindowsTask(ctx: ServiceContext): string {
  const args = [quoteSystemd(ctx.cli), ...webArgs(ctx).map(quoteSystemd)].join(' ');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>intec web dashboard</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${xmlEscape(ctx.user ?? safeUserName())}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${xmlEscape(ctx.user ?? safeUserName())}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>3</Count>',
    '    </RestartOnFailure>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Hidden>true</Hidden>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(ctx.node)}</Command>`,
    `      <Arguments>${xmlEscape(args)}</Arguments>`,
    `      <WorkingDirectory>${xmlEscape(ctx.home)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

function uid(): string {
  return String(process.getuid?.() ?? 501);
}

export function servicePlan(ctx: ServiceContext, platform: NodeJS.Platform = process.platform): ServicePlan {
  const normalized = normalizePlatform(platform);
  const artifactPath = serviceArtifactPath(ctx.home, platform);
  if (normalized === 'darwin') {
    return {
      platform: 'darwin',
      kind: 'launchd',
      label: LAUNCHD_LABEL,
      artifacts: [{ path: artifactPath, content: renderLaunchAgent(ctx) }],
      install: [
        { command: 'launchctl', args: ['bootstrap', `gui/${uid()}`, artifactPath] },
      ],
      uninstall: [
        { command: 'launchctl', args: ['bootout', `gui/${uid()}/${LAUNCHD_LABEL}`] },
      ],
      start: [{ command: 'launchctl', args: ['bootstrap', `gui/${uid()}`, artifactPath] }],
      stop: [{ command: 'launchctl', args: ['bootout', `gui/${uid()}/${LAUNCHD_LABEL}`] }],
      status: [{ command: 'launchctl', args: ['print', `gui/${uid()}/${LAUNCHD_LABEL}`] }],
      // A plist only takes effect on bootstrap, which restarts the job; `intec web restart`
      // writes the file and bootstraps it again anyway.
      reload: [],
      limitations: [
        'KeepAlive=true: launchd khởi động lại ngay khi tiến trình chết, kể cả khi bạn kill tay.',
        'stop dùng launchctl bootout nên service không tự chạy lại tới lần start kế tiếp.',
        'launchd không có tuỳ chọn tương đương KillMode=process của systemd; bootout dừng job cùng các tiến trình con của nó.',
      ],
    };
  }
  if (normalized === 'win32') {
    return {
      platform: 'win32',
      kind: 'schtasks',
      label: WINDOWS_TASK,
      artifacts: [{ path: artifactPath, content: renderWindowsTask(ctx), encoding: 'utf16le' }],
      install: [{ command: 'schtasks', args: ['/create', '/tn', WINDOWS_TASK, '/xml', artifactPath, '/f'] }],
      uninstall: [
        { command: 'schtasks', args: ['/end', '/tn', WINDOWS_TASK] },
        { command: 'schtasks', args: ['/delete', '/tn', WINDOWS_TASK, '/f'] },
      ],
      start: [{ command: 'schtasks', args: ['/run', '/tn', WINDOWS_TASK] }],
      stop: [{ command: 'schtasks', args: ['/end', '/tn', WINDOWS_TASK] }],
      status: [{ command: 'schtasks', args: ['/query', '/tn', WINDOWS_TASK] }],
      // The task XML is recreated by `/create` on the next install; there is no reload step.
      reload: [],
      limitations: [
        'RestartOnFailure của Task Scheduler tối thiểu 1 phút, nên kill tay có thể mất tới ~1 phút mới chạy lại.',
        'Task chạy với LogonType InteractiveToken: chỉ khởi động khi user đăng nhập, và schtasks /create /xml có thể cần shell Administrator tuỳ chính sách máy.',
        'Task Scheduler không đặt được biến môi trường, nên ORCA_CLI_COMMAND và INTEC_PI_COMMAND không ghi vào task; Orca CLI phải có trên PATH của user, pi thì dashboard tự tìm ở ~/.bun/bin và ~/.local/bin lúc khởi động.',
        'Windows không có tuỳ chọn tương đương KillMode=process; schtasks /end kết thúc task cùng các tiến trình con trong job object của nó.',
      ],
    };
  }
  return {
    platform: 'linux',
    kind: 'systemd',
    label: LINUX_UNIT,
    artifacts: [{ path: artifactPath, content: renderSystemdUnit(ctx) }],
    install: [
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      { command: 'systemctl', args: ['--user', 'enable', '--now', LINUX_UNIT] },
    ],
    uninstall: [
      { command: 'systemctl', args: ['--user', 'disable', '--now', LINUX_UNIT] },
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
    ],
    start: [{ command: 'systemctl', args: ['--user', 'start', LINUX_UNIT] }],
    stop: [{ command: 'systemctl', args: ['--user', 'stop', LINUX_UNIT] }],
    status: [{ command: 'systemctl', args: ['--user', 'is-active', LINUX_UNIT] }],
    reload: [{ command: 'systemctl', args: ['--user', 'daemon-reload'] }],
    limitations: [
      'systemd user manager phải chạy: bật `loginctl enable-linger $USER` nếu muốn service sống sau khi logout.',
      'Restart=on-failure: kill -9 được coi là lỗi nên systemd khởi động lại sau RestartSec=5.',
      'KillMode=process: stop/restart chỉ dừng chính tiến trình intec web, không giết `intec todo review` đang chạy trong cùng cgroup.',
    ],
  };
}

export function serviceInstalled(home: string, platform: NodeJS.Platform = process.platform): boolean {
  return fs.existsSync(serviceArtifactPath(home, platform));
}

function artifactBytes(artifact: ServiceArtifact): Buffer {
  if (artifact.encoding === 'utf16le') {
    // schtasks /xml rejects a UTF-8 file, so write a BOM and UTF-16LE like Windows expects.
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(artifact.content, 'utf16le')]);
  }
  return Buffer.from(artifact.content);
}

function writeArtifact(artifact: ServiceArtifact): void {
  fs.mkdirSync(path.dirname(artifact.path), { recursive: true });
  fs.writeFileSync(artifact.path, artifactBytes(artifact));
}

export type CommandRunner = (command: ServiceCommand) => void;
export type CommandCapture = (command: ServiceCommand) => { ok: boolean; output: string };

function execCommand(command: ServiceCommand): void {
  execFileSync(command.command, command.args, { stdio: ['ignore', 'inherit', 'inherit'] });
}

function execCapture(command: ServiceCommand): { ok: boolean; output: string } {
  try {
    const output = execFileSync(command.command, command.args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, output: output.trim() };
  } catch (e) {
    const failed = e as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}`.trim() || failed.message || 'failed' };
  }
}

export interface ServiceRunOptions {
  context: ServiceContext;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
  log?: (line: string) => void;
  run?: CommandRunner;
  capture?: CommandCapture;
  /** Test seam: treat this as the real home so activation commands are reachable. */
  realHome?: string;
}

/** Activation is skipped for a dry run, a test home, or another OS's manager. */
function mayActivate(options: ServiceRunOptions): { ok: boolean; reason: string | null } {
  if (options.dryRun) return { ok: false, reason: null };
  const platform = options.platform ?? process.platform;
  if (normalizePlatform(platform) !== normalizePlatform(process.platform)) {
    return { ok: false, reason: `không chạy ${normalizePlatform(platform)} manager trên ${process.platform}; chỉ ghi file` };
  }
  const realHome = options.realHome ?? os.homedir();
  if (path.resolve(options.context.home) !== path.resolve(realHome)) {
    return { ok: false, reason: `--home khác ${realHome}, nên bỏ qua lệnh service manager; file nằm trong ${options.context.home}` };
  }
  return { ok: true, reason: null };
}

export interface InstallResult {
  plan: ServicePlan;
  artifacts: ServiceArtifact[];
  wrote: boolean;
  activated: boolean;
  skipped: string | null;
}

export function installService(options: ServiceRunOptions): InstallResult {
  const log = options.log ?? (() => {});
  const plan = servicePlan(options.context, options.platform);
  const activation = mayActivate(options);
  if (options.dryRun) {
    return { plan, artifacts: plan.artifacts, wrote: false, activated: false, skipped: null };
  }
  for (const artifact of plan.artifacts) writeArtifact(artifact);
  if (!activation.ok) {
    if (activation.reason) log(activation.reason);
    return { plan, artifacts: plan.artifacts, wrote: true, activated: false, skipped: activation.reason };
  }
  const run = options.run ?? execCommand;
  for (const command of plan.install) {
    try {
      run(command);
    } catch (e) {
      throw new Error(`${command.command} ${command.args.join(' ')} thất bại: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { plan, artifacts: plan.artifacts, wrote: true, activated: true, skipped: null };
}

export interface ServiceRefreshResult {
  plan: ServicePlan;
  /** Artifacts whose text differed from the installed file and were rewritten. */
  updated: string[];
  /** True when the service manager was told to re-read them. */
  reloaded: boolean;
  skipped: string | null;
}

/**
 * Directives this release requires from an installed systemd unit. They are added in place so the
 * file keeps everything it was installed with (`--port`, `--host`, `--public-host`, `--home`),
 * which the restart command cannot reproduce from its own flags.
 */
export const REQUIRED_UNIT_DIRECTIVES = ['KillMode=process'];

/** Idempotent text upgrade for an installed unit; anything it cannot anchor on is left alone. */
export function upgradeUnitText(text: string): { text: string; skipped: string | null } {
  const lines = text.split('\n');
  // A unit that already names the directive is left alone, even with another value: an explicit
  // choice by the operator beats this release's default.
  const missing = REQUIRED_UNIT_DIRECTIVES.filter((directive) => {
    const key = `${directive.split('=')[0]}=`;
    return !lines.some((line) => line.startsWith(key));
  });
  if (missing.length === 0) return { text, skipped: null };
  // `RestartSec` is the line this release renders right before them; without it the file is not
  // ours to edit, so say so instead of reporting an update that never happened.
  if (!lines.some((line) => line.startsWith('RestartSec='))) {
    return {
      text,
      skipped: `unit thiếu RestartSec= nên không tự thêm ${missing.join(', ')}; chạy \`intec web service install\` để ghi lại unit`,
    };
  }
  return { text: text.replace(/^(RestartSec=.*)$/m, (line) => [line, ...missing].join('\n')), skipped: null };
}

/**
 * Apply the current release's directives to an installed unit and reload the manager when the
 * text changed, so an upgrade that adds one also reaches a machine that installed an older unit.
 * Nothing is created here, and the systemd unit is the only file patched in place: launchd and
 * Task Scheduler have neither a reload step nor a way to add a directive to a loaded job, so
 * those stay as installed until `intec web service install` re-renders them.
 */
export function refreshService(options: ServiceRunOptions): ServiceRefreshResult {
  const log = options.log ?? (() => {});
  const plan = servicePlan(options.context, options.platform);
  if (plan.kind !== 'systemd') return { plan, updated: [], reloaded: false, skipped: null };
  const skipped: string[] = [];
  const updates = plan.artifacts.flatMap((artifact) => {
    if (!fs.existsSync(artifact.path)) return [];
    const current = fs.readFileSync(artifact.path, 'utf-8');
    const upgraded = upgradeUnitText(current);
    if (upgraded.skipped) {
      skipped.push(upgraded.skipped);
      return [];
    }
    return upgraded.text === current ? [] : [{ path: artifact.path, content: upgraded.text }];
  });
  const skipReason = skipped[0] ?? null;
  if (skipReason) log(skipReason);
  if (options.dryRun) {
    return { plan, updated: updates.map((update) => update.path), reloaded: false, skipped: skipReason };
  }
  for (const update of updates) fs.writeFileSync(update.path, update.content);
  if (updates.length === 0 || plan.reload.length === 0) {
    return { plan, updated: updates.map((update) => update.path), reloaded: false, skipped: skipReason };
  }
  const activation = mayActivate(options);
  if (!activation.ok) {
    if (activation.reason) log(activation.reason);
    return { plan, updated: updates.map((update) => update.path), reloaded: false, skipped: activation.reason };
  }
  const run = options.run ?? execCommand;
  for (const command of plan.reload) {
    try {
      run(command);
    } catch (e) {
      // Same wording as installService: the operator needs the command that failed.
      throw new Error(`${command.command} ${command.args.join(' ')} thất bại: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { plan, updated: updates.map((update) => update.path), reloaded: true, skipped: skipReason };
}

export interface UninstallResult {
  plan: ServicePlan;
  existed: boolean;
  deactivated: boolean;
  skipped: string | null;
}

export function uninstallService(options: ServiceRunOptions): UninstallResult {
  const log = options.log ?? (() => {});
  const plan = servicePlan(options.context, options.platform);
  const existed = plan.artifacts.some((artifact) => fs.existsSync(artifact.path));
  const activation = mayActivate(options);
  if (options.dryRun) {
    return { plan, existed, deactivated: false, skipped: null };
  }
  if (activation.ok && existed) {
    const run = options.run ?? execCommand;
    for (const command of plan.uninstall) {
      try {
        run(command);
      } catch (e) {
        // A manager that already dropped the unit is not a failure worth stopping for.
        log(`${command.command} ${command.args.join(' ')}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } else if (activation.reason) {
    log(activation.reason);
  }
  for (const artifact of plan.artifacts) fs.rmSync(artifact.path, { force: true });
  return { plan, existed, deactivated: activation.ok && existed, skipped: activation.reason };
}

export interface ServiceStatusResult {
  plan: ServicePlan;
  installed: boolean;
  active: boolean | null;
  detail: string;
}

export function serviceStatus(options: ServiceRunOptions): ServiceStatusResult {
  const plan = servicePlan(options.context, options.platform);
  const installed = plan.artifacts.some((artifact) => fs.existsSync(artifact.path));
  if (!installed) return { plan, installed, active: false, detail: `chưa cài (không có ${serviceArtifactPath(options.context.home, options.platform)})` };
  const activation = mayActivate({ ...options });
  if (!activation.ok) {
    return { plan, installed, active: null, detail: `${plan.kind} chỉ đọc được trên ${plan.platform}; file đã có` };
  }
  const capture = options.capture ?? execCapture;
  const result = capture(plan.status[0]);
  return { plan, installed, active: result.ok, detail: result.output || (result.ok ? 'active' : 'inactive') };
}

export function runServiceCommand(command: ServiceCommand, run: CommandRunner = execCommand): void {
  run(command);
}
