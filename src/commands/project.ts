/** `intec project`: the per-machine project registry. */
import fs from 'node:fs';
import { csvFlag } from '../args.js';
import { renderTable } from '../table.js';
import {
  listOrcaRepos, loadRegistry, registryPath, resolveProjects, saveRegistry, validateName,
  type ProjectRegistry,
} from '../projects.js';
import { expandHome } from '../paths.js';

const PROJECT_USAGE = 'usage: intec project list|add <name> --cwd <path> [--role dev]|remove <name>|resolve <name[,name]> [--json]';

/** Registry commands are per-machine and work from any directory, not only the kit repo. */
export function project(home: string, flags: Record<string, string | boolean>, positional: string[]): void {
  const [sub, name] = positional;
  const json = flags.json === true;
  const file = registryPath(home);
  switch (sub) {
    case 'list': {
      const reg = loadRegistry(home);
      if (json) {
        console.log(JSON.stringify(reg?.sessions ?? [], null, 2));
        return;
      }
      if (!reg) {
        console.log(`no registry at ${file} — create one with: intec project add <name> --cwd <path>`);
        return;
      }
      const rows = reg.sessions.map((e) => [
        e.name, e.cwd, e.role, fs.existsSync(expandHome(e.cwd, home)) ? 'ok' : 'MISSING',
      ]);
      console.log(file);
      console.log(renderTable(['name', 'cwd', 'role', 'cwd state'], rows));
      return;
    }
    case 'add': {
      validateName(name);
      const cwd = typeof flags.cwd === 'string' ? flags.cwd : '';
      if (!cwd) throw new Error('intec project add requires --cwd <path>');
      if (!fs.existsSync(expandHome(cwd, home)) && flags.force !== true) {
        throw new Error(`${cwd} does not exist (use --force to register it anyway)`);
      }
      const reg: ProjectRegistry = loadRegistry(home) ?? { version: 1, sessions: [] };
      if (reg.sessions.some((e) => e.name === name)) throw new Error(`"${name}" already exists in ${file}`);
      reg.sessions.push({ name, cwd, role: typeof flags.role === 'string' ? flags.role : 'dev' });
      if (flags['dry-run'] === true) {
        console.log(`dry run — would add "${name}" to ${file}`);
        return;
      }
      saveRegistry(home, reg);
      console.log(`added "${name}" to ${file}`);
      return;
    }
    case 'remove': {
      validateName(name);
      const reg = loadRegistry(home);
      if (!reg || !reg.sessions.some((e) => e.name === name)) throw new Error(`"${name}" is not in ${file}`);
      reg.sessions = reg.sessions.filter((e) => e.name !== name);
      if (flags['dry-run'] === true) {
        console.log(`dry run — would remove "${name}" from ${file}`);
        return;
      }
      saveRegistry(home, reg);
      console.log(`removed "${name}" from ${file}`);
      return;
    }
    case 'resolve': {
      const names = csvFlag(name) ?? [];
      if (names.length === 0) throw new Error('usage: intec project resolve <name[,name]> [--json]');
      const reg = loadRegistry(home);
      if (!reg) throw new Error(`no registry at ${file}`);
      const resolved = resolveProjects(reg, names, home, listOrcaRepos());
      if (json) {
        console.log(JSON.stringify(resolved, null, 2));
        return;
      }
      console.log(renderTable(
        ['name', 'cwd', 'role', 'orca repo id', 'base'],
        resolved.map((r) => [r.name, r.cwd, r.role, r.repoId, r.baseRef ?? '(repo default)']),
      ));
      return;
    }
    default:
      throw new Error(PROJECT_USAGE);
  }
}
