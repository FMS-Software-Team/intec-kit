// Adapter lifecycle tests: exercise the real registered tools and event
// handlers through a minimal fake ExtensionAPI. Only the harness surface is
// faked; binding persistence is real (temp state dir), and fail-closed paths
// run the real adapter gating code up to the native boundary they cannot cross.
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV_STATE } from '../src/core.js';
import {
  ENV_CONTEXT,
  FLAG_CONTEXT,
  FLAG_STATE,
  POINTER_CUSTOM_TYPE,
  registerOrcaMailboxAdapter,
  type AdapterContext,
  type AdapterHooks,
  type ExtensionApiLike,
} from '../src/adapters/shared.js';

type ToolEntry = { execute: (...args: unknown[]) => Promise<{ details: unknown }> } & Record<string, unknown>;
type Handler = (event: unknown, ctx: AdapterContext) => unknown;

interface FakeApi extends ExtensionApiLike {
  handlers: Map<string, Handler[]>;
  tools: Map<string, ToolEntry>;
  flags: Map<string, string | boolean | undefined>;
  /** Tool names the harness would not expose to the model this session. */
  inactiveTools: Set<string>;
}

function fakeApi(): FakeApi {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, ToolEntry>();
  const flags = new Map<string, string | boolean | undefined>();
  const inactiveTools = new Set<string>();
  return {
    handlers,
    tools,
    flags,
    inactiveTools,
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler as Handler);
      handlers.set(event, list);
    },
    registerTool(tool) {
      tools.set(tool.name, tool as unknown as ToolEntry);
    },
    registerFlag(name, options) {
      // Declaration must not clobber a value the "CLI" already supplied.
      if (!flags.has(name)) flags.set(name, options?.default);
    },
    getFlag(name) {
      return flags.get(name);
    },
    // The observed registry: only tool names the harness would actually expose.
    getActiveTools() {
      return [...tools.keys()].filter((name) => !inactiveTools.has(name));
    },
  };
}

function fakeCtx(sessionId?: string, file?: string): AdapterContext {
  return {
    cwd: '/work',
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => file,
    },
  };
}

const PI_HOOKS: AdapterHooks = {
  runtime: 'pi',
  sessionBoundary: ['session_start', 'session_tree'],
  compaction: ['session_compact'],
};

const OMP_HOOKS: AdapterHooks = {
  runtime: 'omp',
  sessionBoundary: ['session_start', 'session_switch', 'session_branch'],
  compaction: ['session_compact', 'retry_fallback_applied'],
};

function fire(api: FakeApi, event: string, payload: unknown, ctx: AdapterContext): unknown {
  const handlers = api.handlers.get(event) ?? [];
  let last: unknown;
  for (const handler of handlers) last = handler(payload, ctx);
  return last;
}

interface ToolDetails {
  status: string;
  error?: { code: string; message: string };
}

async function callTool(api: FakeApi, name: string, params: Record<string, unknown>, ctx: AdapterContext): Promise<ToolDetails> {
  const tool = api.tools.get(name);
  expect(tool, `tool ${name} registered`).toBeTruthy();
  const result = await tool!.execute('call-1', params, undefined, undefined, ctx);
  return result.details as ToolDetails;
}

/**
 * Orca CLI stub speaking the nested receipt envelope {ok,result,_meta} plus a
 * preflight-ready variant exposing the orchestration command surface.
 */
function writeOrcaStub(dir: string): string {
  const path = join(dir, 'fake-orca.sh');
  writeFileSync(
    path,
    `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  status)
    printf '%s' '{"ok":true,"result":{"caller":{"orcaSessionId":"sess-native"}},"_meta":{"runtimeId":"rt-stub"}}'
    ;;
  orchestration)
    case "$2" in
      run-show)
        printf '%s' '{"ok":true,"result":{"run":{"id":"run-1","coordinator_handle":"term-coord","legacy":0}},"_meta":{"runtimeId":"rt-stub"}}'
        ;;
      run-current)
        printf '%s' '{"ok":true,"result":{"run":{"id":"run-1"}},"_meta":{"runtimeId":"rt-stub"}}'
        ;;
      dispatch-show)
        printf '%s' '{"ok":true,"result":{"dispatch":{"id":"disp-1","run_id":"run-1","status":"dispatched","contract_version":1,"assignee_handle":"term-worker","assignee_orca_session_id":"sess-native"}},"_meta":{"runtimeId":"rt-stub"}}'
        ;;
      check)
        printf '%s' '{"ok":true,"result":{"deliveryId":null,"messages":[],"count":0,"timedOut":false,"mutation":{"requestId":"req-check-1"}},"_meta":{"runtimeId":"rt-stub"}}'
        ;;
      request-show)
        printf '%s' '{"ok":true,"result":{"state":"absent"},"_meta":{"runtimeId":"rt-stub"}}'
        ;;
      *)
        printf '%s' '{"ok":false,"error":{"code":"invalid_argument","message":"stub has no fixture for $2"}}'
        exit 1
        ;;
    esac
    ;;
  *)
    printf '%s' '{"ok":false,"error":{"code":"invalid_argument","message":"stub has no fixture for $1"}}'
    exit 1
    ;;
esac
`,
    { mode: 0o755 },
  );
  return path;
}

function writePreflightOrcaStub(dir: string): string {
  const path = join(dir, 'fake-orca-preflight.sh');
  writeFileSync(
    path,
    `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  status)
    printf '%s' '{"ok":true,"result":{"runtime":{"reachable":true,"state":"ready"}},"_meta":{"runtimeId":"rt-stub"}}'
    ;;
  orchestration)
    printf 'Commands:\\n  send\\n  check\\n  reply\\n  inbox\\n  run-show\\n  run-current\\n  dispatch-show\\n  request-show\\n  ask\\n'
    ;;
  skills)
    printf '# orchestration guide\\n'
    ;;
  *)
    exit 1
    ;;
esac
`,
    { mode: 0o755 },
  );
  return path;
}

function writeBinding(dir: string, orcaPath: string, role: 'coordinator' | 'worker'): string {
  const path = join(dir, `binding-${role}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      role,
      orca: orcaPath,
      cwd: dir,
      runId: 'run-1',
      terminal: role === 'coordinator' ? 'term-coord' : 'term-worker',
      ...(role === 'worker' ? { taskId: 'task-1', dispatchId: 'disp-1' } : {}),
    }),
  );
  return path;
}

/** Bind through the shipped tool path; returns the context path the durable pointer records. */
async function boundPointer(api: FakeApi, sessionId: string, role: 'coordinator' | 'worker' = 'coordinator'): Promise<string> {
  const orca = writeOrcaStub(stateDir);
  const contextPath = writeBinding(stateDir, orca, role);
  const bound = await callTool(api, 'orca_mailbox_bind', { context: contextPath }, fakeCtx(sessionId));
  expect(bound.status).toBe('ok');
  return contextPath;
}

let stateDir: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'orca-mailbox-adapter-'));
  savedEnv = { [ENV_CONTEXT]: process.env[ENV_CONTEXT], [ENV_STATE]: process.env[ENV_STATE] };
  delete process.env[ENV_CONTEXT];
  delete process.env[ENV_STATE];
});

afterEach(() => {
  for (const key of [ENV_CONTEXT, ENV_STATE]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(stateDir, { recursive: true, force: true });
});


describe('fail-closed binding gate', () => {
  it('blocks mailbox ops when the runtime supplies no session identity', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const result = await callTool(api, 'orca_mailbox_status', {}, fakeCtx(undefined));
    expect(result.status).toBe('blocked');
    expect(result.error?.code).toBe('no_session_identity');
  });

  it('blocks mailbox ops on an unbound session without touching native state', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const names = ['orca_mailbox_ask', 'orca_mailbox_receive', 'orca_mailbox_reply', 'orca_mailbox_recover', 'orca_mailbox_status'] as const;
    for (const name of names) {
      const result = await callTool(api, name, { question: 'q', messageId: 'm', answer: 'a' }, fakeCtx('sess-1'));
      expect(result.status, name).toBe('blocked');
      expect(result.error?.code, name).toBe('not_bound');
    }
  });

  it('blocks when the context file is not valid binding JSON, before any native call', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    const bad = join(stateDir, 'not-a-binding.json');
    writeFileSync(bad, '{"nope": true}');
    api.flags.set(FLAG_CONTEXT, bad);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const result = await callTool(api, 'orca_mailbox_status', {}, fakeCtx('sess-1'));
    expect(result.status).toBe('blocked');
    expect(result.error?.code).toBe('invalid_binding');
  });

  it('env context path is honored when no flag is set', async () => {
    const api = fakeApi();
    process.env[ENV_STATE] = stateDir;
    const bad = join(stateDir, 'env-binding.json');
    writeFileSync(bad, 'not json at all');
    process.env[ENV_CONTEXT] = bad;
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const result = await callTool(api, 'orca_mailbox_status', {}, fakeCtx('sess-env'));
    expect(result.status).toBe('blocked');
    expect(result.error?.code).toBe('invalid_binding');
    expect(result.error?.message).toContain('not valid JSON');
  });

  it('prefers the launch flag over the durable per-session pointer', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const sessionId = 'sess-flag-wins';
    // Persist the durable pointer through the real bind path.
    const pointerContext = await boundPointer(api, sessionId);
    const flagBinding = join(stateDir, 'flag-binding.json');
    writeFileSync(flagBinding, '{"still": "invalid"}');
    api.flags.set(FLAG_CONTEXT, flagBinding);
    const result = await callTool(api, 'orca_mailbox_status', {}, fakeCtx(sessionId));
    // The flag path is the one that got read, not the still-valid pointer path.
    expect(result.error?.code).toBe('invalid_binding');
    expect(result.error?.message).not.toContain('not found');
    expect(result.error?.message).not.toContain(pointerContext);
  });

  it('falls back to the durable per-session pointer and never leaks across sessions', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const sessionId = 'sess-persisted';
    const contextPath = await boundPointer(api, sessionId);
    rmSync(contextPath);
    const bound = await callTool(api, 'orca_mailbox_status', {}, fakeCtx(sessionId));
    expect(bound.error?.code).toBe('invalid_binding');
    expect(bound.error?.message).toContain('not found');
    // A different session must not see this session's pointer.
    const other = await callTool(api, 'orca_mailbox_status', {}, fakeCtx('sess-other'));
    expect(other.error?.code).toBe('not_bound');
  });

});

describe('ephemeral pending reminders', () => {
  it('injects one bound pointer per turn and deduplicates within the turn', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const ctx = fakeCtx('sess-life');
    await boundPointer(api, 'sess-life');
    const messages = [{ role: 'user', content: 'hi' }];
    const first = fire(api, 'context', { messages }, ctx) as { messages: { customType?: string; display?: boolean; content?: string }[] };
    const pointer = first.messages.at(-1)!;
    expect(pointer.customType).toBe(POINTER_CUSTOM_TYPE);
    expect(pointer.display).toBe(false);
    // Same turn, second request: deduplicated, no second pointer.
    const second = fire(api, 'context', { messages: first.messages }, ctx) as { messages: { customType?: string }[] };
    expect(second.messages.filter((m) => m.customType === POINTER_CUSTOM_TYPE)).toHaveLength(0);
    // After a clean turn_end the delivered item is settled; a newly armed item
    // produces the next pointer.
    fire(api, 'turn_end', {}, ctx);
    fire(api, 'session_compact', {}, ctx);
    const third = fire(api, 'context', { messages: second.messages }, ctx) as { messages: { customType?: string; content?: string }[] };
    const pointer3 = third.messages.at(-1)!;
    expect(pointer3.customType).toBe(POINTER_CUSTOM_TYPE);
  });

  it('session boundaries re-arm the bound reminder', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, OMP_HOOKS);
    const ctx = fakeCtx('sess-omp');
    await boundPointer(api, 'sess-omp');
    const messages = [{ role: 'user', content: 'hi' }];
    fire(api, 'context', { messages }, ctx);
    fire(api, 'turn_end', {}, ctx);
    fire(api, 'session_switch', { reason: 'resume' }, ctx);
    const res = fire(api, 'context', { messages }, ctx) as { messages: { customType?: string }[] };
    expect(res.messages.filter((m) => m.customType === POINTER_CUSTOM_TYPE)).toHaveLength(1);
  });

  it('does not inject a pointer when the bound reminder has been settled', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const ctx = fakeCtx('sess-settled');
    await boundPointer(api, 'sess-settled');
    const messages = [{ role: 'user', content: 'hi' }];
    fire(api, 'context', { messages }, ctx);
    fire(api, 'turn_end', {}, ctx);
    const res = fire(api, 'context', { messages }, ctx) as { messages: { customType?: string }[] };
    expect(res.messages.filter((m) => m.customType === POINTER_CUSTOM_TYPE)).toHaveLength(0);
  });

  it('leaves an ordinary unbound session dormant across lifecycle events', () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, OMP_HOOKS);
    const ctx = fakeCtx('ordinary-session');
    const messages = [{ role: 'user', content: 'normal work' }];
    fire(api, 'session_start', {}, ctx);
    fire(api, 'session_switch', {}, ctx);
    fire(api, 'session_compact', {}, ctx);
    const result = fire(api, 'context', { messages }, ctx) as { messages: unknown[] };
    expect(result.messages).toEqual(messages);
  });
});

describe('observed active-tool registry', () => {
  it('readiness is blocked when a required registered tool is not active in this harness', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    // Registered but deactivated by the harness: registration alone proves nothing.
    api.inactiveTools.add('orca_mailbox_recover');

    const workspace = join(stateDir, 'ws');
    const planDir = join(workspace, 'plan');
    const home = join(workspace, 'home');
    mkdirSync(planDir, { recursive: true });
    mkdirSync(join(home, '.pi', 'agent', 'skills', 'ak-cook'), { recursive: true });
    mkdirSync(join(home, '.pi', 'agent', 'extensions', 'intec-orca-mailbox'), { recursive: true });
    writeFileSync(join(home, '.pi', 'agent', 'extensions', 'intec-orca-mailbox', 'index.js'), '// adapter\n');
    writeFileSync(join(home, '.pi', 'agent', 'skills', 'ak-cook', 'SKILL.md'), '# ak-cook\n');
    const plan = join(planDir, 'plan.md');
    writeFileSync(plan, '# plan\n');
    writeFileSync(
      join(planDir, 'execution-requirements.json'),
      JSON.stringify({ schemaVersion: 1, inventoryComplete: true, tools: [] }),
    );

    const result = await callTool(
      api,
      'orca_plan_preflight',
      { plan, orca: writePreflightOrcaStub(stateDir), home },
      fakeCtx('sess-preflight'),
    );
    expect(result.status).toBe('blocked');
    const report = (result as { receipt?: { preflight?: { checks?: { id: string; status: string; evidence?: string }[] } } })
      .receipt?.preflight;
    const adapterCheck = report?.checks?.find((c) => c.id === 'adapter-orca-mailbox');
    expect(adapterCheck?.status).toBe('missing');
    expect(adapterCheck?.evidence).toContain('orca_mailbox_recover');
  });
});
describe('binding lifecycle with a stubbed Orca CLI at the process boundary', () => {
  // The double lives at the real external boundary: an executable script
  // speaking the documented --json receipt protocol. Everything between the
  // tool call and the subprocess — binding parse, native verify, pointer
  // persistence, role gate, recover-before-op — is the shipped code path.
  let orcaPath: string;
  let bindingPath: string;


  beforeEach(() => {
    orcaPath = writeOrcaStub(stateDir);
    bindingPath = writeBinding(stateDir, orcaPath, 'coordinator');
  });

  it('persists a coordinator session pointer and serves local status', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const ctx = fakeCtx('sess-live');
    const bound = await callTool(api, 'orca_mailbox_bind', { context: bindingPath }, ctx);
    expect(bound.status).toBe('ok');
    // The durable pointer now boots this session without flag/env context.
    const status = await callTool(api, 'orca_mailbox_status', {}, ctx);
    expect(status.status).toBe('ok');
    expect((status as { receipt?: { core?: { runId?: string } } }).receipt?.core?.runId).toBe('run-1');
  });

  it('reports unreadable durable state as unknown rather than healthy local status', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const ctx = fakeCtx('sess-corrupt');
    const bound = await callTool(api, 'orca_mailbox_bind', { context: bindingPath }, ctx);
    expect(bound.status).toBe('ok');
    const empty = await callTool(api, 'orca_mailbox_receive', {}, ctx);
    expect(empty.status).toBe('pending');
    const actor = readdirSync(stateDir, { withFileTypes: true }).find((entry) => entry.isDirectory() && entry.name.startsWith('actor-'));
    expect(actor).toBeDefined();
    writeFileSync(join(stateDir, actor!.name, 'state.json'), 'invalid JSON');
    const status = await callTool(api, 'orca_mailbox_status', {}, ctx);
    expect(status.status).toBe('unknown');
    expect(status.error?.code).toBe('state_corrupt');
  });

  it('enforces worker-only ask against a coordinator binding before any mailbox op', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const ctx = fakeCtx('sess-coord');
    const bound = await callTool(api, 'orca_mailbox_bind', { context: bindingPath }, ctx);
    expect(bound.status).toBe('ok');
    const ask = await callTool(api, 'orca_mailbox_ask', { question: 'may I?' }, ctx);
    expect(ask.status).toBe('blocked');
    expect(ask.error?.code).toBe('role_mismatch');
  });

  it('verifies a worker binding through its Dispatch and serves status', async () => {
    const api = fakeApi();
    api.flags.set(FLAG_STATE, stateDir);
    registerOrcaMailboxAdapter(api, PI_HOOKS);
    const ctx = fakeCtx('sess-worker');
    const bound = await callTool(api, 'orca_mailbox_bind', { context: writeBinding(stateDir, orcaPath, 'worker') }, ctx);
    expect(bound.status).toBe('ok');
    const status = await callTool(api, 'orca_mailbox_status', {}, ctx);
    expect(status.status).toBe('ok');
    expect((status as { receipt?: { core?: { dispatchId?: string } } }).receipt?.core?.dispatchId).toBe('disp-1');
  });
});
