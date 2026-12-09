import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  LAUNCHD_LABEL, LINUX_UNIT, WINDOWS_TASK, installService, refreshService, renderLaunchAgent,
  renderSystemdUnit, renderWindowsTask, serviceArtifactPath, serviceContext, serviceInstalled,
  servicePlan, serviceStatus, uninstallService, type ServiceCommand, type ServiceContext,
} from '../src/dashboard/service.js';
import { webLogPath, writeWebState } from '../src/dashboard/daemon.js';

/** `/healthz` stand-in, so the restart path sees a healthy server without spawning one. */
async function fakeHealthServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: null, port: 0 }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
    }),
  };
}

let home: string;
let ctx: ServiceContext;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-service-'));
  ctx = serviceContext({
    home,
    node: '/usr/bin/node',
    cli: '/opt/intec-kit/dist/cli.js',
    port: 4317,
    host: '127.0.0.1',
    user: 'BOX\\vif',
  });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const commands = (list: ServiceCommand[]): string[] => list.map((c) => `${c.command} ${c.args.join(' ')}`);

/** The home is a temp dir per test run, so snapshots keep it out of the fixture. */
const portable = (text: string): string => text.split(home).join('<home>');

describe('rendered service files', () => {
  it('renders a systemd user unit that keeps the CLI in the foreground', () => {
    const unit = renderSystemdUnit(ctx);
    expect(unit).toContain('[Service]');
    expect(unit).toContain('Type=simple');
    expect(unit).toContain('Environment=INTEC_WEB_MODE=service');
    expect(unit).toContain('ExecStart=/usr/bin/node /opt/intec-kit/dist/cli.js web --port 4317 --host 127.0.0.1');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('RestartSec=5');
    // Stopping the dashboard must not take a review child in the same cgroup with it.
    expect(unit).toContain('KillMode=process');
    expect(unit).toContain(`StandardOutput=append:${ctx.logPath}`);
    expect(unit).toContain('WantedBy=default.target');
    expect(unit).not.toContain('web start');
    expect(portable(unit)).toMatchSnapshot();
  });

  it('renders a LaunchAgent that keeps the process alive', () => {
    const plist = renderLaunchAgent(ctx);
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain('<string>/usr/bin/node</string>');
    expect(plist).toContain('<string>--port</string>');
    expect(plist).toContain(`<string>${ctx.logPath}</string>`);
    expect(portable(plist)).toMatchSnapshot();
  });

  it('renders a Task Scheduler XML with logon trigger and restart-on-failure', () => {
    const xml = renderWindowsTask(ctx);
    expect(xml).toContain('<Task version="1.3"');
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toContain('<RestartOnFailure>');
    expect(xml).toContain('<Interval>PT1M</Interval>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<Hidden>true</Hidden>');
    expect(xml).toContain('<Command>/usr/bin/node</Command>');
    expect(xml).toContain('web --port 4317 --host 127.0.0.1');
    expect(xml).toContain('BOX\\vif');
    expect(portable(xml)).toMatchSnapshot();
  });

  it('pins ORCA_CLI_COMMAND when the installer resolved an Orca executable', () => {
    const pinned = serviceContext({
      home, node: '/usr/bin/node', cli: '/cli.js', port: 4317, host: '127.0.0.1', orca: '/home/me/.local/bin/orca-ide',
    });
    expect(renderSystemdUnit(pinned)).toContain('Environment=ORCA_CLI_COMMAND=/home/me/.local/bin/orca-ide');
    expect(renderLaunchAgent(pinned)).toContain('<key>ORCA_CLI_COMMAND</key>');
    // Without a resolved executable the unit stays clean and the child keeps normal PATH lookup.
    expect(renderSystemdUnit(ctx)).not.toContain('ORCA_CLI_COMMAND');
  });

  it('pins INTEC_PI_COMMAND when the installer resolved a pi executable', () => {
    const pinned = serviceContext({
      home, node: '/usr/bin/node', cli: '/cli.js', port: 4317, host: '127.0.0.1', pi: '/home/me/.bun/bin/pi',
    });
    expect(renderSystemdUnit(pinned)).toContain('Environment=INTEC_PI_COMMAND=/home/me/.bun/bin/pi');
    expect(renderLaunchAgent(pinned)).toContain('<key>INTEC_PI_COMMAND</key>');
    expect(renderLaunchAgent(pinned)).toContain('<string>/home/me/.bun/bin/pi</string>');
    // Without a resolved executable nothing extra is emitted on either manager.
    expect(renderSystemdUnit(ctx)).not.toContain('INTEC_PI_COMMAND');
    expect(renderLaunchAgent(ctx)).not.toContain('INTEC_PI_COMMAND');
  });

  it('says on Windows that the task cannot pin INTEC_PI_COMMAND, so the server resolves pi itself', () => {
    const pinned = serviceContext({
      home, node: '/usr/bin/node', cli: '/cli.js', port: 4317, host: '127.0.0.1', pi: '/home/me/.bun/bin/pi',
    });
    expect(renderWindowsTask(pinned)).not.toContain('INTEC_PI_COMMAND');
    expect(servicePlan(pinned, 'win32').limitations.join(' ')).toContain('INTEC_PI_COMMAND');
  });

  it('adds --home only when the service runs for another home', () => {
    const custom = serviceContext({ home, node: '/usr/bin/node', cli: '/cli.js', port: 4400, host: '0.0.0.0' });
    if (path.resolve(home) === path.resolve(os.homedir())) return;
    expect(renderSystemdUnit(custom)).toContain(`web --port 4400 --host 0.0.0.0 --home ${home}`);
  });

  it('maps each platform to its own artifact and commands', () => {
    const linux = servicePlan(ctx, 'linux');
    expect(linux.artifacts[0].path).toBe(path.join(home, '.config', 'systemd', 'user', LINUX_UNIT));
    expect(commands(linux.install)).toEqual([
      'systemctl --user daemon-reload',
      `systemctl --user enable --now ${LINUX_UNIT}`,
    ]);
    expect(commands(linux.stop)).toEqual([`systemctl --user stop ${LINUX_UNIT}`]);
    expect(linux.limitations.join(' ')).toMatch(/linger/);

    const mac = servicePlan(ctx, 'darwin');
    expect(mac.artifacts[0].path).toBe(path.join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`));
    expect(mac.install[0].command).toBe('launchctl');
    expect(mac.install[0].args[0]).toBe('bootstrap');
    expect(commands(mac.stop)[0]).toContain(`bootout gui/${process.getuid?.() ?? 501}/${LAUNCHD_LABEL}`);
    expect(mac.limitations.join(' ')).toMatch(/KeepAlive/);

    const win = servicePlan(ctx, 'win32');
    expect(win.artifacts[0].path).toBe(serviceArtifactPath(home, 'win32'));
    expect(win.artifacts[0].encoding).toBe('utf16le');
    expect(commands(win.install)[0]).toContain(`schtasks /create /tn ${WINDOWS_TASK} /xml`);
    expect(commands(win.stop)[0]).toBe(`schtasks /end /tn ${WINDOWS_TASK}`);
    expect(win.limitations.join(' ')).toMatch(/1 phút/);

    // An unknown platform falls back to the systemd plan rather than inventing one.
    expect(servicePlan(ctx, 'freebsd' as NodeJS.Platform).kind).toBe('systemd');
  });
});

describe('install and uninstall', () => {
  it('writes nothing in a dry run', () => {
    const result = installService({ context: ctx, platform: 'linux', dryRun: true });
    expect(result.wrote).toBe(false);
    expect(result.artifacts).toHaveLength(1);
    expect(fs.existsSync(result.plan.artifacts[0].path)).toBe(false);
    expect(result.plan.artifacts[0].content).toContain('ExecStart=');
  });

  it('writes the unit but skips the manager for a test home', () => {
    const ran: string[] = [];
    const result = installService({
      context: ctx,
      platform: 'linux',
      run: (command) => ran.push(commands([command])[0]),
      log: () => {},
    });
    expect(result.wrote).toBe(true);
    expect(result.activated).toBe(false);
    expect(result.skipped).toMatch(/--home khác/);
    expect(ran).toEqual([]);
    const file = path.join(home, '.config', 'systemd', 'user', LINUX_UNIT);
    expect(fs.readFileSync(file, 'utf-8')).toBe(renderSystemdUnit(ctx));
    expect(serviceInstalled(home, 'linux')).toBe(true);
  });

  it('runs the activation commands when the home is the real one', () => {
    const ran: string[] = [];
    const result = installService({
      context: ctx,
      platform: 'linux',
      realHome: home,
      run: (command) => ran.push(commands([command])[0]),
    });
    expect(result.activated).toBe(true);
    expect(ran).toEqual([
      'systemctl --user daemon-reload',
      `systemctl --user enable --now ${LINUX_UNIT}`,
    ]);
  });

  it('rewrites an outdated unit and reloads the manager', () => {
    installService({ context: ctx, platform: 'linux', realHome: home, run: () => {} });
    const file = path.join(home, '.config', 'systemd', 'user', LINUX_UNIT);
    // An install from before this release: the same unit without the new directive.
    fs.writeFileSync(file, renderSystemdUnit(ctx).replace('KillMode=process\n', ''));
    const ran: string[] = [];
    const result = refreshService({
      context: ctx,
      platform: 'linux',
      realHome: home,
      run: (command) => ran.push(commands([command])[0]),
    });
    expect(result.updated).toEqual([file]);
    expect(result.reloaded).toBe(true);
    expect(ran).toEqual(['systemctl --user daemon-reload']);
    expect(fs.readFileSync(file, 'utf-8')).toContain('KillMode=process');

    // A unit that already matches is left alone, and nothing is reloaded for nothing.
    const again = refreshService({
      context: ctx,
      platform: 'linux',
      realHome: home,
      run: (command) => ran.push(commands([command])[0]),
    });
    expect(again.updated).toEqual([]);
    expect(again.reloaded).toBe(false);
    expect(ran).toEqual(['systemctl --user daemon-reload']);
  });

  it('patches an installed unit without losing the flags it was installed with', () => {
    const installedContext = serviceContext({
      home, node: '/usr/bin/node', cli: '/cli.js', port: 4400, host: '0.0.0.0', publicHosts: ['intec.example.com'],
    });
    installService({ context: installedContext, platform: 'linux', realHome: home, run: () => {} });
    const file = path.join(home, '.config', 'systemd', 'user', LINUX_UNIT);
    fs.writeFileSync(file, renderSystemdUnit(installedContext).replace('KillMode=process\n', ''));

    // A bare `intec web restart` carries no flags, so the patch must not re-render from defaults.
    refreshService({ context: ctx, platform: 'linux', realHome: home, run: () => {} });
    const text = fs.readFileSync(file, 'utf-8');
    expect(text).toContain('KillMode=process');
    expect(text).toContain('web --port 4400 --host 0.0.0.0 --public-host intec.example.com');
  });

  it('never creates a unit that was not installed', () => {
    const result = refreshService({ context: ctx, platform: 'linux', realHome: home, run: () => {} });
    expect(result.updated).toEqual([]);
    expect(result.reloaded).toBe(false);
    expect(fs.existsSync(serviceArtifactPath(home, 'linux'))).toBe(false);
  });

  it('reports which reload command failed instead of throwing raw', () => {
    installService({ context: ctx, platform: 'linux', realHome: home, run: () => {} });
    const file = path.join(home, '.config', 'systemd', 'user', LINUX_UNIT);
    fs.writeFileSync(file, renderSystemdUnit(ctx).replace('KillMode=process\n', ''));
    expect(() => refreshService({
      context: ctx,
      platform: 'linux',
      realHome: home,
      run: () => {
        throw new Error('Failed to connect to bus');
      },
    })).toThrow(/systemctl --user daemon-reload thất bại: Failed to connect to bus/);
  });

  it('says so when a hand-edited unit has no anchor to patch', () => {
    const file = path.join(home, '.config', 'systemd', 'user', LINUX_UNIT);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '[Service]\nExecStart=/usr/bin/node /cli.js web\n');
    const logs: string[] = [];
    const ran: string[] = [];
    const result = refreshService({
      context: ctx,
      platform: 'linux',
      realHome: home,
      log: (line) => logs.push(line),
      run: (command) => ran.push(commands([command])[0]),
    });
    expect(result.updated).toEqual([]);
    expect(result.reloaded).toBe(false);
    expect(result.skipped).toMatch(/RestartSec=/);
    expect(logs.join(' ')).toMatch(/service install/);
    expect(ran).toEqual([]);
    expect(fs.readFileSync(file, 'utf-8')).not.toContain('KillMode=');
  });

  it('reports which manager command failed', () => {
    expect(() => installService({
      context: ctx,
      platform: 'linux',
      realHome: home,
      run: () => {
        throw new Error('Failed to connect to bus');
      },
    })).toThrow(/systemctl --user daemon-reload thất bại: Failed to connect to bus/);
  });

  it('removes the unit and stops the manager on uninstall', () => {
    installService({ context: ctx, platform: 'linux', realHome: home, run: () => {} });
    const file = path.join(home, '.config', 'systemd', 'user', LINUX_UNIT);
    expect(fs.existsSync(file)).toBe(true);

    const ran: string[] = [];
    const result = uninstallService({
      context: ctx,
      platform: 'linux',
      realHome: home,
      run: (command) => ran.push(commands([command])[0]),
    });
    expect(result.existed).toBe(true);
    expect(result.deactivated).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(ran).toEqual([
      `systemctl --user disable --now ${LINUX_UNIT}`,
      'systemctl --user daemon-reload',
    ]);

    // Nothing left to remove: a second uninstall is a no-op, not an error.
    const again = uninstallService({ context: ctx, platform: 'linux', realHome: home, run: () => {} });
    expect(again.existed).toBe(false);
  });

  it('continues uninstall when the manager already forgot the unit', () => {
    installService({ context: ctx, platform: 'linux', realHome: home, run: () => {} });
    const result = uninstallService({
      context: ctx,
      platform: 'linux',
      realHome: home,
      run: () => {
        throw new Error('Unit intec-web.service not loaded');
      },
      log: () => {},
    });
    expect(result.existed).toBe(true);
    expect(fs.existsSync(path.join(home, '.config', 'systemd', 'user', LINUX_UNIT))).toBe(false);
  });

  it('records why activation was skipped so the CLI can print it', () => {
    const result = installService({ context: ctx, platform: 'linux', run: () => {} });
    expect(result.activated).toBe(false);
    expect(result.skipped).toContain('--home khác');
    expect(result.skipped).toContain(ctx.home);
  });

  it('writes the Windows task file as UTF-16 with a BOM', () => {
    installService({ context: ctx, platform: 'win32', run: () => {} });
    const file = serviceArtifactPath(home, 'win32');
    const bytes = fs.readFileSync(file);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xfe);
    expect(bytes.toString('utf16le')).toContain('<Task version="1.3"');
  });
});

describe('CLI dry run', () => {
  it('renders the plan before any password exists', async () => {
    const { web } = await import('../src/commands.js');
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(String(line));
    });
    try {
      await web(home, { 'dry-run': true, port: '4399' }, ['service', 'install']);
    } finally {
      spy.mockRestore();
    }
    const output = lines.join('\n');
    expect(output).toContain('intec-web.service');
    expect(output).toContain('ExecStart=');
    expect(output).toContain('sẽ chạy: systemctl --user daemon-reload');
    // A dry run writes nothing.
    expect(fs.existsSync(serviceArtifactPath(home, 'linux'))).toBe(false);
  });
});

describe('service status', () => {
  it('says the service is not installed before any artifact exists', () => {
    const status = serviceStatus({ context: ctx, platform: 'linux' });
    expect(status).toMatchObject({ installed: false, active: false });
    expect(status.detail).toMatch(/chưa cài/);
  });

  it('reports the manager answer for an installed service', () => {
    installService({ context: ctx, platform: 'linux', realHome: home, run: () => {} });
    const active = serviceStatus({
      context: ctx,
      platform: 'linux',
      realHome: home,
      capture: (command) => ({ ok: true, output: command.args.includes('is-active') ? 'active' : '' }),
    });
    expect(active).toMatchObject({ installed: true, active: true, detail: 'active' });

    const inactive = serviceStatus({
      context: ctx,
      platform: 'linux',
      realHome: home,
      capture: () => ({ ok: false, output: 'inactive' }),
    });
    expect(inactive).toMatchObject({ installed: true, active: false, detail: 'inactive' });
  });

  it('cannot read another OS manager but still reports the artifact', () => {
    installService({ context: ctx, platform: 'darwin', run: () => {} });
    const status = serviceStatus({ context: ctx, platform: 'darwin', capture: () => ({ ok: true, output: '' }) });
    if (process.platform !== 'darwin') {
      expect(status).toMatchObject({ installed: true, active: null });
    }
  });
});

describe('public hosts in the service file', () => {
  it('renders one --public-host pair per authority, in order, for all three managers', () => {
    const withHosts = serviceContext({
      home,
      node: '/usr/bin/node',
      cli: '/opt/intec-kit/dist/cli.js',
      port: 4317,
      host: '127.0.0.1',
      publicHosts: ['intec.example.com', 'intec.example.com:8443'],
      user: 'BOX\\vif',
    });
    const args = 'web --port 4317 --host 127.0.0.1 --public-host intec.example.com --public-host intec.example.com:8443';
    expect(renderSystemdUnit(withHosts)).toContain(`ExecStart=/usr/bin/node /opt/intec-kit/dist/cli.js ${args}`);
    expect(renderWindowsTask(withHosts)).toContain(args);
    const plist = renderLaunchAgent(withHosts);
    const first = plist.indexOf('<string>intec.example.com</string>');
    const second = plist.indexOf('<string>intec.example.com:8443</string>');
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(plist.match(/<string>--public-host<\/string>/g)).toHaveLength(2);
  });

  it('adds nothing to the rendered files when no authority was given', () => {
    // The snapshot fixtures prove the bytes; this pins that nothing renders from an empty field.
    expect(ctx.publicHosts).toBeUndefined();
    expect(renderSystemdUnit(ctx)).not.toContain('--public-host');
    expect(renderLaunchAgent(ctx)).not.toContain('--public-host');
    expect(renderWindowsTask(ctx)).not.toContain('--public-host');
  });

  it('refuses a bad authority before rendering or writing anything', async () => {
    const { web } = await import('../src/commands.js');
    await expect(web(home, { 'dry-run': true, 'public-host': 'https://x.example' }, ['service', 'install'], {
      'public-host': ['https://x.example'],
    })).rejects.toThrow(/không hợp lệ/);
    expect(fs.existsSync(serviceArtifactPath(home, 'linux'))).toBe(false);
  });

  it('writes the canonical authority into the unit a dry run prints', async () => {
    const { web } = await import('../src/commands.js');
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(String(line));
    });
    try {
      await web(home, { 'dry-run': true, 'public-host': 'INTEC.example.com.:443' }, ['service', 'install'], {
        'public-host': ['INTEC.example.com.:443'],
      });
    } finally {
      spy.mockRestore();
    }
    const output = lines.join('\n');
    expect(output).toContain('--public-host intec.example.com');
    expect(output).not.toContain('--public-host INTEC');
    expect(fs.existsSync(serviceArtifactPath(home, 'linux'))).toBe(false);
  });
});

describe('public host with an installed service', () => {
  it('refuses --public-host on start and restart before stopping the service', async () => {
    const { web } = await import('../src/commands.js');
    // Any existing unit file is enough: the guard runs before the manager is asked anything.
    const unit = serviceArtifactPath(home, 'linux');
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, '[Service]\n');
    const flags = { 'public-host': 'intec.example.com' };
    const repeated = { 'public-host': ['intec.example.com'] };
    const ran: string[] = [];
    const runService = (command: ServiceCommand): void => {
      ran.push(`${command.command} ${command.args.join(' ')}`);
    };
    await expect(web(home, flags, ['start'], repeated, { runService })).rejects.toThrow(/service install/);
    await expect(web(home, flags, ['restart'], repeated, { runService })).rejects.toThrow(/service install/);
    // Nothing was stopped or started, and the unit file is untouched.
    expect(ran).toEqual([]);
    expect(fs.readFileSync(unit, 'utf-8')).toBe('[Service]\n');
  });

  it('restarts through the service manager when the flagless call keeps stored hosts', async () => {
    const { web } = await import('../src/commands.js');
    const unit = serviceArtifactPath(home, 'linux');
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, '[Service]\n');
    const health = await fakeHealthServer();
    try {
      // A dead pid from the previous service run, plus the hosts that run had declared.
      writeWebState(home, {
        version: 1,
        pid: 999_999_999,
        port: health.port,
        host: '127.0.0.1',
        mode: 'service',
        controlKey: 'control',
        startedAt: new Date().toISOString(),
        logPath: webLogPath(home),
        publicHosts: ['intec.example.com'],
      });
      const ran: string[] = [];
      const lines: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
        lines.push(String(line));
      });
      try {
        await expect(web(home, { port: String(health.port) }, ['restart'], {}, {
          runService: (command) => ran.push(`${command.command} ${command.args.join(' ')}`),
        })).resolves.toBeUndefined();
      } finally {
        spy.mockRestore();
      }
      // The unit owns the list, so the stop then start pair runs and nothing is re-passed to it.
      expect(ran[0]).toContain('systemctl --user stop');
      expect(ran[1]).toContain('systemctl --user start');
      expect(lines.join('\n')).not.toContain('công khai:');
    } finally {
      await health.close();
    }
  });

  it('keeps the stored hosts when restart names none, and replaces them when it does', async () => {
    const { resolveRestartPublicHosts } = await import('../src/commands.js');
    expect(resolveRestartPublicHosts([], ['intec.example.com'])).toEqual(['intec.example.com']);
    expect(resolveRestartPublicHosts(['new.example'], ['intec.example.com'])).toEqual(['new.example']);
    expect(resolveRestartPublicHosts([], undefined)).toEqual([]);
  });
});
