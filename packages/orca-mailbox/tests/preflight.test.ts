import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { preflight, EXPECTED_ADAPTER_TOOLS } from '../src/preflight.js';
import type { DependencyCheck, PreflightReport, RuntimeKind } from '../src/types.js';

/**
 * Behavior tests for the sourced dependency preflight. Every fixture is a real
 * executable script or real file tree under a tmpdir; the only mutation is a
 * scoped process.env.PATH override. Fake `orca` reproduces the observed native
 * surface (status JSON + orchestration help tokens + bundled guide).
 */

const HERE = path.dirname(new URL(import.meta.url).pathname);
const NODE_BIN = path.dirname(process.execPath);

const FAKE_ORCA_SH = `#!/bin/sh
case "$1" in
  status)
    printf '{"ok":true,"result":{"runtime":{"reachable":true,"state":"ready"}},"_meta":{"runtimeId":"rt-test"}}\\n'
    ;;
  orchestration)
    printf 'Commands:\\n  run-create\\n  send\\n  check\\n  reply\\n  inbox\\n  run-show\\n  run-current\\n  dispatch-show\\n  request-show\\n  ask\\n  task-create\\n'
    ;;
  skills)
    printf '# Orca orchestration\\nask and check\\n'
    ;;
  *)
    printf 'orca fake\\n'
    ;;
esac
`;

interface Fixture {
  root: string;
  bin: string;
  home: string;
  planDir: string;
  plan: string;
  requirements: string;
  orca: string;
}

let savedPath = '';
let fixture: Fixture;

function makeExe(dir: string, name: string, script: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, script, { mode: 0o755 });
  return p;
}

function writeRequirements(fixture: Fixture, tools: unknown[], overrides: Record<string, unknown> = {}): void {
  fs.writeFileSync(
    fixture.requirements,
    JSON.stringify({ schemaVersion: 1, inventoryComplete: true, tools, ...overrides }, null, 2),
  );
}

function runtimeHome(fixture: Fixture, runtime: string): string {
  if (runtime === 'pi' || runtime === 'omp') return path.join(fixture.home, `.${runtime}`, 'agent');
  return path.join(fixture.home, `.${runtime}`);
}

function installAdapter(fixture: Fixture, runtime: string): void {
  const ext = path.join(runtimeHome(fixture, runtime), 'extensions', 'intec-orca-mailbox');
  fs.mkdirSync(ext, { recursive: true });
  fs.writeFileSync(path.join(ext, 'index.js'), '// adapter entry\n');
}

function installAkCook(fixture: Fixture, runtime: string, where: 'runtime' | 'shared' = 'runtime'): void {
  const skills = where === 'runtime'
    ? path.join(runtimeHome(fixture, runtime), 'skills')
    : path.join(fixture.home, '.agents', 'skills');
  const dir = path.join(skills, 'ak-cook');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '# ak-cook\n');
}

function check(report: PreflightReport, id: string): DependencyCheck {
  const c = report.checks.find((x) => x.id === id);
  if (!c) throw new Error(`check '${id}' absent; got: ${report.checks.map((x) => x.id).join(',')}`);
  return c;
}

function baseOptions(fixture: Fixture, runtime: RuntimeKind = 'pi'): {
  plan: string;
  runtime: RuntimeKind;
  orca: string;
  home: string;
  cwd: string;
} {
  return {
    plan: fixture.plan,
    runtime,
    orca: fixture.orca,
    home: fixture.home,
    cwd: fixture.root,
  };
}

beforeEach(() => {
  savedPath = process.env.PATH ?? '';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-preflight-'));
  const bin = path.join(root, 'bin');
  const planDir = path.join(root, 'plan');
  const home = path.join(root, 'home');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(planDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const orca = makeExe(bin, 'orca', FAKE_ORCA_SH);
  fixture = {
    root,
    bin,
    home,
    planDir,
    plan: path.join(planDir, 'plan.md'),
    requirements: path.join(planDir, 'execution-requirements.json'),
    orca,
  };
  fs.writeFileSync(fixture.plan, '# test plan\n');
  // Deterministic PATH: only the fixture bin and node's own dir, so real
  // executables on this host can never leak into probes.
  process.env.PATH = `${bin}${path.delimiter}${NODE_BIN}`;
});

afterEach(() => {
  process.env.PATH = savedPath;
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('preflight inventory gate', () => {
  it('blocks when the requirements inventory file is absent', async () => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    const inv = check(report, 'requirements-inventory');
    expect(inv.status).toBe('unknown');
    expect(inv.required).toBe(true);
  });

  it('blocks when inventoryComplete is not true even if tools exist', async () => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
    writeRequirements(fixture, [], { inventoryComplete: false });
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'requirements-inventory').status).toBe('unknown');
  });

  it('blocks on malformed inventory rather than fabricating readiness', async () => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
    fs.writeFileSync(fixture.requirements, '{"schemaVersion":1,"inventoryComplete":true,"tools":[{"id":"x"}]}');
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'requirements-inventory').status).toBe('unknown');
    expect(report.checks.filter((c) => c.id.startsWith('dep:'))).toHaveLength(0);
  });
});

describe('preflight declared tool probes', () => {
  beforeEach(() => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
  });

  it('missing required executable blocks; unrelated-runtime entry is skipped entirely', async () => {
    writeRequirements(fixture, [
      { id: 'need-tool', kind: 'executable', required: true, source: 'plan phase 1', executable: 'definitely-not-installed-xyz' },
      { id: 'omp-only', kind: 'executable', required: true, source: 'plan phase 1', executable: 'also-missing-abc', runtime: 'omp' },
    ]);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'dep:need-tool').status).toBe('missing');
    expect(report.checks.find((c) => c.id === 'dep:omp-only')).toBeUndefined();
  });

  it('executable installed but probe fails is unknown, never false ready', async () => {
    makeExe(fixture.bin, 'brokentool', '#!/bin/sh\nexit 3\n');
    writeRequirements(fixture, [
      { id: 'broke', kind: 'executable', required: true, source: 'phase', executable: 'brokentool' },
    ]);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    const c = check(report, 'dep:broke');
    expect(c.status).toBe('unknown');
    expect(c.level).toBe('installed');
  });

  it('executable minVersion is enforced against probe output', async () => {
    makeExe(fixture.bin, 'oldtool', '#!/bin/sh\necho "oldtool 1.2.3"\n');
    writeRequirements(fixture, [
      { id: 'old', kind: 'executable', required: true, source: 'phase', executable: 'oldtool', minVersion: '2.0.0' },
    ]);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'dep:old').status).toBe('missing');
  });

  it('rejects arbitrary probe argv beyond the non-mutating allowlist', async () => {
    writeRequirements(fixture, [
      { id: 'evil', kind: 'executable', required: true, source: 'phase', executable: 'pi', probe: 'install' },
    ]);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'requirements-inventory').status).toBe('unknown');
  });

  it('verifies installed entries without executing dependency code or declared scripts', async () => {
    fs.writeFileSync(path.join(fixture.planDir, 'worker.sh'), '#!/bin/sh\n');
    const marker = path.join(fixture.root, 'must-not-execute');
    const sideEffect = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`;
    fs.writeFileSync(path.join(fixture.planDir, 'run.js'), sideEffect);
    fs.writeFileSync(
      path.join(fixture.planDir, 'package.json'),
      JSON.stringify({ scripts: { 'phase:run': 'node run.js' }, devDependencies: { 'fake-dep': '^1' } }),
    );
    // Declaration is not enough: the dep must also resolve as an installed module.
    fs.mkdirSync(path.join(fixture.planDir, 'node_modules', 'fake-dep'), { recursive: true });
    fs.writeFileSync(
      path.join(fixture.planDir, 'node_modules', 'fake-dep', 'package.json'),
      JSON.stringify({ name: 'fake-dep', version: '1.0.0', main: 'index.js' }),
    );
    fs.writeFileSync(path.join(fixture.planDir, 'node_modules', 'fake-dep', 'index.js'), sideEffect);
    writeRequirements(fixture, [
      { id: 'wf', kind: 'file', required: true, source: 'phase', path: 'worker.sh', mustBe: 'file' },
      { id: 'ps', kind: 'package-script', required: true, source: 'phase', packageJson: 'package.json', script: 'phase:run', requiresDeps: ['fake-dep'] },
    ]);
    const report = await preflight(baseOptions(fixture));
    expect(check(report, 'dep:wf')).toMatchObject({ status: 'ready', level: 'context-verified' });
    expect(check(report, 'dep:ps')).toMatchObject({ status: 'ready', level: 'context-verified' });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('package-script dep declared but not installed is missing, not ready', async () => {
    fs.writeFileSync(
      path.join(fixture.planDir, 'package.json'),
      JSON.stringify({ scripts: { 'phase:run': 'node run.js' }, devDependencies: { 'never-installed-dep': '^9' } }),
    );
    writeRequirements(fixture, [
      { id: 'ps', kind: 'package-script', required: true, source: 'phase', packageJson: 'package.json', script: 'phase:run', requiresDeps: ['never-installed-dep'] },
    ]);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'dep:ps').status).toBe('missing');
  });

  it('package-script missing declared dep is missing', async () => {
    fs.writeFileSync(
      path.join(fixture.planDir, 'package.json'),
      JSON.stringify({ scripts: { 'phase:run': 'node run.js' } }),
    );
    writeRequirements(fixture, [
      { id: 'ps', kind: 'package-script', required: true, source: 'phase', packageJson: 'package.json', script: 'phase:run', requiresDeps: ['vitest'] },
    ]);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'dep:ps').status).toBe('missing');
  });

  it('blocks required dependency readiness when the Node probe has no usable receipt', async () => {
    const depDir = path.join(fixture.planDir, 'node_modules', 'fake-dep');
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify({ name: 'fake-dep', main: 'index.js' }));
    fs.writeFileSync(path.join(depDir, 'index.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(fixture.planDir, 'package.json'),
      JSON.stringify({ scripts: { build: 'node run.js' }, dependencies: { 'fake-dep': '^1' } }));
    makeExe(fixture.bin, 'node', '#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v22.0.0; else echo not-json; fi\n');
    writeRequirements(fixture, [
      { id: 'ps', kind: 'package-script', required: true, source: 'phase', packageJson: 'package.json', script: 'build', requiresDeps: ['fake-dep'] },
    ]);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'dep:ps').status).toBe('unknown');
  });

  it('http service: 5xx without explicit expectation is missing, 200 is ready', async () => {
    const server = createServer((req, res) => {
      res.statusCode = req.url === '/health' ? 200 : 500;
      res.end('x');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      writeRequirements(fixture, [
        { id: 'up', kind: 'service', required: true, source: 'phase', service: 'http', url: `http://127.0.0.1:${port}/health` },
        { id: 'down', kind: 'service', required: false, source: 'phase', service: 'http', url: `http://127.0.0.1:${port}/broken` },
      ]);
      const report = await preflight(baseOptions(fixture));
      expect(check(report, 'dep:up')).toMatchObject({ status: 'ready', level: 'capability-verified' });
      expect(check(report, 'dep:down')).toMatchObject({ status: 'missing' });
    } finally {
      server.close();
    }
  });

  it('http service URL credentials and query are redacted from evidence', async () => {
    const server = createServer((_req, res) => { res.statusCode = 401; res.end(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      writeRequirements(fixture, [
        { id: 'sec', kind: 'service', required: false, source: 'phase', service: 'http', url: `http://user:secret@127.0.0.1:${port}/ep?token=abc` },
      ]);
      const report = await preflight(baseOptions(fixture));
      const c = check(report, 'dep:sec');
      expect(c.status).toBe('missing');
      expect(c.evidence).not.toContain('secret');
      expect(c.evidence).not.toContain('token=abc');
      expect(c.evidence).not.toContain('user:');
    } finally {
      server.close();
    }
  });

});

describe('preflight adapter registration distinction', () => {
  beforeEach(() => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
    writeRequirements(fixture, []);
  });

  it('adapter file installed but no observed registration is unknown and blocks', async () => {
    installAdapter(fixture, 'pi');
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    const c = check(report, 'adapter-orca-mailbox');
    expect(c.status).toBe('unknown');
    expect(c.level).toBe('installed');
  });

  it('installed + observed full registration is ready', async () => {
    installAdapter(fixture, 'pi');
    const report = await preflight({
      ...baseOptions(fixture),
      registeredTools: [...EXPECTED_ADAPTER_TOOLS],
    });
    expect(check(report, 'adapter-orca-mailbox')).toMatchObject({ status: 'ready', level: 'capability-verified' });
    expect(report.status).toBe('ready');
  });

  it('partial registration names the missing tools and blocks', async () => {
    installAdapter(fixture, 'pi');
    const report = await preflight({
      ...baseOptions(fixture),
      registeredTools: ['orca_mailbox_status'],
    });
    const c = check(report, 'adapter-orca-mailbox');
    expect(c.status).toBe('missing');
    expect(report.status).toBe('blocked');
    expect(c.evidence).toContain('orca_mailbox_ask');
  });
});

describe('preflight runtime selection', () => {
  it('codex runtime needs no adapter and resolves ak-cook via shared ~/.agents/skills', async () => {
    makeExe(fixture.bin, 'codex', '#!/bin/sh\necho "codex-cli 0.5.0"\n');
    installAkCook(fixture, 'codex', 'shared');
    writeRequirements(fixture, []);
    const report = await preflight(baseOptions(fixture, 'codex'));
    expect(report.checks.find((c) => c.id === 'adapter-orca-mailbox')).toBeUndefined();
    expect(check(report, 'agentkit-ak-cook').status).toBe('ready');
    expect(report.status).toBe('ready');
  });

  it('codex runtime blocks when its executable is absent', async () => {
    installAkCook(fixture, 'codex', 'shared');
    writeRequirements(fixture, []);
    const report = await preflight(baseOptions(fixture, 'codex'));
    expect(report.status).toBe('blocked');
    expect(check(report, 'runtime-cli').status).toBe('missing');
  });
});

describe('preflight base checks', () => {
  beforeEach(() => {
    writeRequirements(fixture, []);
  });

  it('missing required runtime executable blocks the whole report', async () => {
    installAkCook(fixture, 'pi');
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'runtime-cli').status).toBe('missing');
  });

  it('orca status unreachable marks the orca check failed with evidence', async () => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
    makeExe(fixture.bin, 'orca', '#!/bin/sh\necho "cannot connect" >&2\nexit 2\n');
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'orca-cli').status).toBe('missing');
    expect(check(report, 'orca-orchestration-commands').status).toBe('unknown');
  });

  it('orca surface missing a required command blocks', async () => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
    makeExe(fixture.bin, 'orca', `#!/bin/sh
case "$1" in
  status) printf '{"ok":true,"result":{"runtime":{"reachable":true,"state":"ready"}},"_meta":{"runtimeId":"rt-test"}}\\n' ;;
  orchestration) printf 'Commands:\\n  send\\n  check\\n  reply\\n' ;;
  skills) printf 'orchestration guide\\n' ;;
esac
`);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    const c = check(report, 'orca-orchestration-commands');
    expect(c.status).toBe('missing');
    expect(c.evidence).toContain('ask');
  });

  it('plan.md missing blocks the plan artifact check', async () => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
    fs.rmSync(fixture.plan);
    const report = await preflight(baseOptions(fixture));
    expect(report.status).toBe('blocked');
    expect(check(report, 'plan-artifact').status).toBe('missing');
  });

});

describe('preflight conditional instrumentation', () => {
  beforeEach(() => {
    makeExe(fixture.bin, 'pi', '#!/bin/sh\necho "pi 1.0.0"\n');
    installAkCook(fixture, 'pi');
    installAdapter(fixture, 'pi');
  });

  function readyWithRegistered(tools: unknown[], planText = '# plan\n'): Promise<PreflightReport> {
    fs.writeFileSync(fixture.plan, planText);
    writeRequirements(fixture, tools);
    return preflight({ ...baseOptions(fixture), registeredTools: [...EXPECTED_ADAPTER_TOOLS] });
  }

  it('plan referencing orca_workflow.py requires python >=3.10 with fcntl', async () => {
    makeExe(fixture.bin, 'python3', `#!/bin/sh
if [ "$1" = "--version" ]; then echo "Python 3.12.1"; exit 0; fi
if [ "$1" = "-c" ]; then exit 0; fi
exit 1
`);
    const report = await readyWithRegistered([], '# plan\nuses orca_workflow.py for tracing\n');
    const c = check(report, 'instrumentation-orca-workflow');
    expect(c.status).toBe('ready');
    expect(report.status).toBe('ready');
  });

  it('old python blocks the instrumentation check', async () => {
    makeExe(fixture.bin, 'python3', `#!/bin/sh
if [ "$1" = "--version" ]; then echo "Python 3.8.10"; exit 0; fi
exit 0
`);
    const report = await readyWithRegistered([], '# plan\nuses orca_workflow.py\n');
    expect(report.status).toBe('blocked');
    expect(check(report, 'instrumentation-orca-workflow').status).toBe('missing');
  });

  it('no instrumentation check when the plan does not reference it', async () => {
    const report = await readyWithRegistered([]);
    expect(report.checks.find((c) => c.id === 'instrumentation-orca-workflow')).toBeUndefined();
  });

  it('workflow referencing ak plan proves the ak plan command surface', async () => {
    makeExe(fixture.bin, 'ak', `#!/bin/sh
if [ "$1" = "plan" ]; then echo "Manage plan dirs"; exit 0; fi
exit 1
`);
    const report = await readyWithRegistered([], '# plan\nrun ak plan list\n');
    expect(check(report, 'agentkit-ak-plan').status).toBe('ready');
    expect(report.status).toBe('ready');
  });
});
