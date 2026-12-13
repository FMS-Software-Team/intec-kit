/** `intec setup`: one pass that leaves a machine ready. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { planAgent } from '../sync.js';
import { planPackages } from '../packages.js';
import { findOnPath, loadRegistry } from '../projects.js';
import { loadTodos, updateQueueSettings, type TodoDefaults } from '../todos.js';
import { DEFAULT_HOST, DEFAULT_PORT } from '../dashboard/server.js';
import { loadAuth, setPassword } from '../dashboard/auth.js';
import { installService, serviceInstalled } from '../dashboard/service.js';
import { loadModels } from '../dashboard/models.js';
import { parseSetupOptions, probeTools, runSetup, type SetupActions } from '../setup.js';
import { type Ctx, baseOpts, cfgFile, init, install, selectedAdapters } from './kit.js';
import { project } from './project.js';
import { serviceContextFor } from './web.js';

/** Units left behind by the removed `intec todo timer` command. */
export const LEGACY_TIMER_UNITS = ['intec-todo.service', 'intec-todo.timer'];

function legacyTimerUnitPaths(home: string): string[] {
  const dir = path.join(home, '.config', 'systemd', 'user');
  return LEGACY_TIMER_UNITS.map((name) => path.join(dir, name));
}

/** Every action here calls the plain command it belongs to; setup owns no logic of its own. */
function setupActions(ctx: Ctx): SetupActions {
  const detected = () => selectedAdapters(ctx, undefined);
  const serviceContextForHome = () => serviceContextFor(ctx.home, DEFAULT_PORT, DEFAULT_HOST);
  return {
    harnesses: () => detected().map((adapter) => adapter.id),
    kitState: () => {
      const detectedNow = detected();
      const opts = baseOpts(ctx, {});
      let pending = 0;
      for (const adapter of detectedNow) {
        const { plan } = planAgent({ ...opts, adapter });
        pending += plan.filter((entry) => entry.action !== 'skip').length;
      }
      // Packages only exist on pi, so a machine without it never waits on them.
      if (detectedNow.some((adapter) => adapter.id === 'pi')) {
        pending += planPackages({ home: ctx.home, manifest: opts.manifest })
          .filter((row) => row.action === 'install').length;
      }
      return { agents: detectedNow.map((adapter) => adapter.id), pending };
    },
    initKit: (dryRun) => {
      if (dryRun) {
        console.log(`dry run — would detect harnesses and write ${cfgFile(ctx)}`);
        return;
      }
      init(ctx);
    },
    installKit: (dryRun) => install(ctx, dryRun ? { 'dry-run': true } : {}),
    projects: () => (loadRegistry(ctx.home)?.sessions ?? []).map((session) => ({ name: session.name, cwd: session.cwd })),
    addProject: (name, cwd) => project(ctx.home, { cwd }, ['add', name]),
    defaultsState: () => {
      const defaults: TodoDefaults = loadTodos(ctx.home).defaults ?? { agent: 'pi', model: null, effort: null };
      return { model: defaults.model, effort: defaults.effort };
    },
    setDefaults: (defaults) => {
      updateQueueSettings(ctx.home, { defaults: { model: defaults.model, effort: defaults.effort } });
    },
    webPasswordSet: () => loadAuth(ctx.home) !== null,
    setWebPassword: (password) => {
      setPassword(ctx.home, password);
    },
    webServiceInstalled: () => serviceInstalled(ctx.home),
    installWebService: (dryRun) => {
      const result = installService({ context: serviceContextForHome(), dryRun, log: (line) => console.log(line) });
      return {
        activated: result.activated,
        skipped: result.skipped,
        artifacts: result.plan.artifacts.map((artifact) => artifact.path),
      };
    },
    legacyTimerUnits: () => legacyTimerUnitPaths(ctx.home).filter((file) => fs.existsSync(file)),
    removeLegacyTimer: (dryRun) => {
      const files = legacyTimerUnitPaths(ctx.home).filter((file) => fs.existsSync(file));
      if (files.length === 0) return;
      if (dryRun) {
        for (const file of files) console.log(`dry run — would remove ${file}`);
        return;
      }
      // A test home has no systemd user session behind it, so only the real one is disabled.
      const realHome = process.platform === 'linux' && path.resolve(ctx.home) === path.resolve(os.homedir());
      if (realHome && files.some((file) => file.endsWith('.timer'))) {
        try {
          execFileSync('systemctl', ['--user', 'disable', '--now', 'intec-todo.timer'], { stdio: 'ignore' });
        } catch {
          // The timer may already be gone; removing the files is what matters.
        }
      }
      for (const file of files) fs.rmSync(file, { force: true });
      if (realHome) {
        try {
          execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
        } catch {
          // No user manager in this session; the files are deleted either way.
        }
      }
    },
    listModels: () => {
      const cache = loadModels({ home: ctx.home, refresh: true });
      return { refs: cache.models.map((model) => model.ref), error: cache.error };
    },
  };
}

/** One pass that leaves a machine ready: kit, projects, defaults, password, web service. */
export async function setup(ctx: Ctx, flags: Record<string, string | boolean>, repeated: Record<string, string[]>): Promise<void> {
  const options = parseSetupOptions(flags, repeated, {
    home: ctx.home,
    cwd: process.cwd(),
    isTTY: process.stdin.isTTY === true,
  });
  const actions = setupActions(ctx);
  const tools = probeTools(actions, { find: findOnPath });
  const result = await runSetup(options, { actions, tools, log: (line) => console.log(line) });
  if (!result.ok) process.exitCode = 1;
}
