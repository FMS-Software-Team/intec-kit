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
  project remove <name> drop a project from the registry
  project resolve <a,b> map projects to absolute cwd + Orca repo id (--json)

options:
  --agent pi,omp,...    limit to these agents
  --skill a,b           limit to these resources (dest names)
  --type skill|agent|rule   resource type for 'new' (default skill)
  --dry-run             show what would change without writing
  --force               overwrite locally-modified destinations
  --no-pull             update: skip git pull
  --home <dir>          use a different home dir (testing)
  --json                project list/resolve: machine-readable output
`;

function main(): void {
  const argv = process.argv.slice(2);
  const { cmd, positional, flags } = parseArgs(argv);
  if (!cmd || cmd === 'help' || flags.help === true) {
    console.log(USAGE);
    process.exit(cmd ? 0 : 1);
  }

  const home = typeof flags.home === 'string' ? flags.home : os.homedir();
  if (cmd === 'project') return commands.project(home, flags, positional);
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const kit = locateKit(process.cwd(), packageRoot);
  const ctx = { kitRoot: kit.root, bundled: kit.bundled, home };

  switch (cmd) {
    case 'init': return commands.init(ctx);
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

try {
  main();
} catch (e) {
  console.error(`intec: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
