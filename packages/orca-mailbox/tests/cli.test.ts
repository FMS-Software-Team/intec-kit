import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.js';

/**
 * CLI boundary tests: argv grammar, JSON output discipline, exit codes, and
 * bootstrap ordering (context read -> validate -> native verify -> storage).
 * Native-verified paths are covered by core; here every assertion stops at a
 * deterministic local boundary so no real Orca mutation ever runs.
 */

const FAKE_ORCA_SH = `#!/bin/sh
case "$1" in
  status)
    printf '{"ok":true,"result":{"runtime":{"reachable":true,"state":"ready"}},"_meta":{"runtimeId":"rt-test"}}\\n'
    ;;
  orchestration)
    printf 'Commands:\\n  send\\n  check\\n  reply\\n  inbox\\n  run-show\\n  run-current\\n  dispatch-show\\n  request-show\\n  ask\\n'
    ;;
  skills)
    printf 'orchestration guide\\n'
    ;;
esac
`;

const NODE_BIN = path.dirname(process.execPath);

interface Captured {
  stdout: string;
  stderr: string;
  json(): Record<string, unknown>;
}

function io(): { io: { out(t: string): void; err(t: string): void }; captured: Captured } {
  const c: Captured = {
    stdout: '',
    stderr: '',
    json() {
      return JSON.parse(this.stdout) as Record<string, unknown>;
    },
  };
  return {
    io: { out: (t) => { c.stdout += t; }, err: (t) => { c.stderr += t; } },
    captured: c,
  };
}

function errorCode(out: Record<string, unknown>): string | undefined {
  return 'error' in out && typeof out.error === 'object' && out.error !== null && 'code' in out.error
    ? String(out.error.code)
    : undefined;
}

function checkIds(report: Record<string, unknown>): string[] {
  if (!('checks' in report) || !Array.isArray(report.checks)) return [];
  return report.checks.map((c) =>
    typeof c === 'object' && c !== null && 'id' in c ? String(c.id) : '?');
}

let root = '';
let savedPath = '';

beforeEach(() => {
  savedPath = process.env.PATH ?? '';
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mailbox-cli-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'orca'), FAKE_ORCA_SH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pi'), '#!/bin/sh\necho "pi 1.0.0"\n', { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${NODE_BIN}`;
});

afterEach(() => {
  process.env.PATH = savedPath;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('cli help and usage', () => {

  it('unknown command exits 2 with a JSON error', async () => {
    const { io: i, captured } = io();
    const code = await main(['frobnicate'], i);
    expect(code).toBe(2);
    expect(captured.json().error).toMatchObject({ code: 'usage' });
  });

  it('ask without a question exits 2 without touching a context', async () => {
    const { io: i, captured } = io();
    const code = await main(['ask', '--context', path.join(root, 'b.json')], i);
    expect(code).toBe(2);
    expect(captured.json().error).toMatchObject({ code: 'usage' });
  });

  it('ask with a relative --context exits 2 (absolute path required)', async () => {
    const { io: i, captured } = io();
    const code = await main(['ask', 'q?', '--context', 'relative/binding.json'], i);
    expect(code).toBe(2);
    expect(captured.json().error).toMatchObject({ code: 'usage' });
  });

});

describe('cli bootstrap ordering (verified before storage)', () => {
  it('mailbox op on an unreadable context reports unknown, exit 2', async () => {
    const { io: i, captured } = io();
    const code = await main(['status', '--context', path.join(root, 'missing.json')], i);
    expect(code).toBe(2);
    expect(captured.json()).toMatchObject({ status: 'unknown', command: 'status' });
  });

  it('mailbox op on a context that fails schema validation exits 2 before verify', async () => {
    const ctx = path.join(root, 'binding.json');
    fs.writeFileSync(ctx, JSON.stringify({ schemaVersion: 1, role: 'worker' }));
    const { io: i, captured } = io();
    const code = await main(['status', '--context', ctx], i);
    expect(code).toBe(2);
    const out = captured.json();
    expect(out.status).toBe('unknown');
    expect(errorCode(out)).toBe('binding-invalid');
  });

  it('mailbox op on non-JSON context exits 2', async () => {
    const ctx = path.join(root, 'binding.json');
    fs.writeFileSync(ctx, 'not json {');
    const { io: i, captured } = io();
    const code = await main(['receive', '--context', ctx], i);
    expect(code).toBe(2);
    expect(errorCode(captured.json())).toBe('context-invalid');
  });
});

describe('cli bind', () => {
  it('bind without --input exits 2', async () => {
    const { io: i, captured } = io();
    const code = await main(['bind'], i);
    expect(code).toBe(2);
    expect(captured.json().error).toMatchObject({ code: 'usage' });
  });

  it('bind on an unreadable input exits 2 and writes nothing', async () => {
    const { io: i, captured } = io();
    const code = await main(['bind', '--input', path.join(root, 'nope.json')], i);
    expect(code).toBe(2);
    expect(errorCode(captured.json())).toBe('input-unreadable');
  });

  it('bind on schema-invalid input exits 2 without native calls or file writes', async () => {
    const input = path.join(root, 'binding.json');
    fs.writeFileSync(input, JSON.stringify({ schemaVersion: 9 }));
    const { io: i, captured } = io();
    const code = await main(['bind', '--input', input, '--context', path.join(root, 'ctx.json')], i);
    expect(code).toBe(2);
    expect(errorCode(captured.json())).toBe('binding-invalid');
    expect(fs.existsSync(path.join(root, 'ctx.json'))).toBe(false);
  });
});

describe('cli preflight (independent of context)', () => {
  function writePlan(): { plan: string; home: string } {
    const planDir = path.join(root, 'plan');
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(planDir), { recursive: true });
    fs.mkdirSync(path.join(home, '.pi', 'agent', 'skills', 'ak-cook'), { recursive: true });
    fs.mkdirSync(path.join(home, '.pi', 'agent', 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(planDir, 'plan.md'), '# plan\n');
    fs.writeFileSync(
      path.join(planDir, 'execution-requirements.json'),
      JSON.stringify({ schemaVersion: 1, inventoryComplete: true, tools: [] }),
    );
    fs.writeFileSync(path.join(home, '.pi', 'agent', 'skills', 'ak-cook', 'SKILL.md'), '# ak-cook\n');
    return { plan: path.join(planDir, 'plan.md'), home };
  }

  it('runs without --context, emits the report JSON, blocked -> exit 1', async () => {
    const { plan, home } = writePlan();
    const { io: i, captured } = io();
    const code = await main(
      ['preflight', '--plan', plan, '--runtime', 'pi', '--home', home,
        '--orca', path.join(root, 'bin', 'orca')],
      i,
    );
    expect(code).toBe(1);
    const report = captured.json();
    expect(report.schemaVersion).toBe(1);
    expect(report.status).toBe('blocked');
    const ids = checkIds(report);
    expect(ids).toContain('adapter-orca-mailbox');
    expect(ids).toContain('runtime-cli');
  });

  it('preflight with an invalid runtime exits 2', async () => {
    const { io: i, captured } = io();
    const code = await main(['preflight', '--plan', 'x.md', '--runtime', 'zsh'], i);
    expect(code).toBe(2);
    expect(captured.json().error).toMatchObject({ code: 'usage' });
  });

  it('preflight accepts codex as a runtime name', async () => {
    const { plan, home } = writePlan();
    fs.mkdirSync(path.join(home, '.agents', 'skills', 'ak-cook'), { recursive: true });
    fs.writeFileSync(path.join(home, '.agents', 'skills', 'ak-cook', 'SKILL.md'), '# ak-cook\n');
    const { io: i, captured } = io();
    const code = await main(
      ['preflight', '--plan', plan, '--runtime', 'codex', '--home', home,
        '--orca', path.join(root, 'bin', 'orca')],
      i,
    );
    // codex executable absent from the scoped PATH -> blocked, never a usage error.
    expect(code).toBe(1);
    const report = captured.json();
    expect(report.status).toBe('blocked');
    const ids = checkIds(report);
    expect(ids).not.toContain('adapter-orca-mailbox');
    expect(ids).toContain('runtime-cli');
  });

  it('preflight without --plan exits 2', async () => {
    const { io: i, captured } = io();
    const code = await main(['preflight', '--runtime', 'pi'], i);
    expect(code).toBe(2);
    expect(captured.json().error).toMatchObject({ code: 'usage' });
  });
});
