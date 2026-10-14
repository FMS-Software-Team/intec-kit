import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrcaMailbox, validateBinding, verifyBinding } from '../src/core.js';
import type { Binding } from '../src/types.js';

/**
 * Behavior-boundary tests. The `orca` executable is a real subprocess
 * (tests/fake-orca.mjs) implementing the observed CLI receipt protocol —
 * FIFO replay-until-ack, request-show states, fencing and mutation request
 * IDs — driven by a per-test scenario file. Assertions target observable
 * MailboxResult status plus durable pointer effects; per-actor state dirs
 * are discovered, never reconstructed from the private naming scheme.
 */

const FIXTURE = fileURLToPath(new URL('./fake-orca.mjs', import.meta.url));
const NODE = process.execPath;

let tmp: string;
let scenario: Record<string, any>;
let stateDir: string;
let invocationLog: string;
let fakeOrcaPath: string;
let wrapperDir: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mailbox-test-'));
  stateDir = path.join(tmp, 'state');
  wrapperDir = path.join(tmp, 'bin');
  fs.mkdirSync(wrapperDir);
  fakeOrcaPath = path.join(wrapperDir, 'orca');
  // The binding requires a real executable file: a thin launcher that execs
  // the fixture under node. This exercises the same spawn() path as the real
  // shim, which is itself a bash launcher script.
  fs.writeFileSync(
    fakeOrcaPath,
    `#!/bin/sh\nFAKE_ORCA_SCENARIO=${JSON.stringify(path.join(tmp, 'scenario.json'))} exec ${JSON.stringify(NODE)} ${JSON.stringify(FIXTURE)} "$@"\n`,
  );
  fs.chmodSync(fakeOrcaPath, 0o755);
  invocationLog = path.join(tmp, 'invocations.jsonl');
  scenario = {
    log: invocationLog,
    callerSessionId: null,
    runs: {},
    dispatches: {},
    commands: {},
  };
  writeScenario();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeScenario(): void {
  scenario.log = invocationLog;
  fs.writeFileSync(path.join(tmp, 'scenario.json'), JSON.stringify(scenario));
}

function invocations(command?: string): string[][] {
  if (!fs.existsSync(invocationLog)) return [];
  return fs
    .readFileSync(invocationLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((a) => !command || a.join(' ').startsWith(command));
}

/** Namespaced actor dirs created under the caller's stateDir root. */
function actorDirs(): string[] {
  if (!fs.existsSync(stateDir)) return [];
  return fs.readdirSync(stateDir).filter((d) => fs.statSync(path.join(stateDir, d)).isDirectory());
}

function actorFile(dir: string, name: string): string {
  return path.join(stateDir, dir, name);
}

function binding(overrides: Partial<Binding> = {}): Binding {
  return {
    schemaVersion: 1,
    role: 'coordinator',
    orca: fakeOrcaPath,
    cwd: tmp,
    runId: 'run_1',
    terminal: 'coord_handle',
    ...overrides,
  };
}

function workerBinding(overrides: Partial<Binding> = {}): Binding {
  return binding({ role: 'worker', terminal: 'w1', taskId: 't1', dispatchId: 'd1', ...overrides });
}

function happyWorkerScenario(): void {
  scenario.callerSessionId = 'sess_w1';
  scenario.runs.run_1 = { id: 'run_1', coordinator_handle: 'coord_handle', legacy: 0 };
  scenario.dispatches.t1 = {
    id: 'd1',
    run_id: 'run_1',
    task_id: 't1',
    status: 'dispatched',
    contract_version: 1,
    assignee_handle: 'w1',
    assignee_orca_session_id: 'sess_w1',
  };
}

function coordinatorScenario(): void {
  scenario.runs.run_1 = { id: 'run_1', coordinator_handle: 'coord_handle', legacy: 0 };
}

function mailbox(b: Binding): OrcaMailbox {
  return new OrcaMailbox({ binding: b, stateDir });
}

describe('validateBinding', () => {

  // Rows are lazy thunks: tmp/fakeOrcaPath only exist after beforeEach, so
  // every input is built inside the test body, never at collection time.
  it.each<[string, () => unknown]>([
    ['non-object', () => null],
    ['bad schemaVersion', () => ({ ...binding(), schemaVersion: 2 })],
    ['bad role', () => ({ ...binding(), role: 'admin' })],
    ['relative orca path', () => ({ ...binding(), orca: 'orca' })],
    ['missing orca executable', () => ({ ...binding(), orca: path.join(tmp, 'no-such-orca') })],
    ['relative cwd', () => ({ ...binding(), cwd: 'rel/dir' })],
    ['empty runId', () => ({ ...binding(), runId: '  ' })],
    ['empty terminal', () => ({ ...binding(), terminal: '' })],
    ['worker missing taskId', () => ({ ...workerBinding(), taskId: undefined })],
    ['worker missing dispatchId', () => ({ ...workerBinding(), dispatchId: undefined })],
    ['bad runtime', () => ({ ...binding(), runtime: 'zsh' })],
    ['identity flag in extraArgs', () => ({ ...workerBinding(), extraArgs: ['--from', 'spoof'] })],
    ['non-allowlisted flag in extraArgs', () => ({ ...workerBinding(), extraArgs: ['--body', 'x'] })],
    ['extraArgs flag missing value', () => ({ ...workerBinding(), extraArgs: ['--environment'] })],
    ['extraArgs bare token', () => ({ ...workerBinding(), extraArgs: ['literal'] })],
    ['extraArgs non-string', () => ({ ...workerBinding(), extraArgs: [7] })],
  ])('rejects %s', (_name, input) => {
    expect(() => validateBinding(input())).toThrow(/invalid binding|binding must be an object/);
  });

});

describe('verifyBinding', () => {
  it('verifies a coordinator by run coordinator_handle without a caller session', async () => {
    coordinatorScenario();
    writeScenario();
    const r = await verifyBinding(binding());
    expect(r.status).toBe('ok');
  });

  it('blocks when the binding terminal is not the run coordinator', async () => {
    scenario.runs.run_1 = { id: 'run_1', coordinator_handle: 'someone_else', legacy: 0 };
    writeScenario();
    const r = await verifyBinding(binding());
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('terminal_mismatch');
  });

  it('blocks a legacy run (inspect only)', async () => {
    scenario.runs.run_1 = { id: 'run_1', coordinator_handle: null, legacy: 1 };
    writeScenario();
    const r = await verifyBinding(binding());
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('legacy_run');
  });

  it('blocks a run that does not exist', async () => {
    writeScenario();
    const r = await verifyBinding(binding());
    expect(r.status).toBe('blocked');
  });

  it('cross-checks run-current when Orca reports a caller session', async () => {
    scenario.callerSessionId = 'sess_c';
    coordinatorScenario();
    scenario.currentRunId = 'run_other';
    writeScenario();
    const r = await verifyBinding(binding());
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('run_mismatch');
  });

  it('verifies a worker whose dispatch, assignee and caller session all match', async () => {
    happyWorkerScenario();
    writeScenario();
    const r = await verifyBinding(workerBinding());
    expect(r.status).toBe('ok');
  });


  it('fences a worker when the task has a different active dispatch', async () => {
    happyWorkerScenario();
    scenario.dispatches.t1.id = 'd_newer_attempt';
    writeScenario();
    const r = await verifyBinding(workerBinding());
    expect(r.status).toBe('fenced');
  });

  it('fences a worker when caller session differs from assignee session', async () => {
    happyWorkerScenario();
    scenario.dispatches.t1.assignee_orca_session_id = 'sess_other';
    writeScenario();
    const r = await verifyBinding(workerBinding());
    expect(r.status).toBe('fenced');
    expect(r.error?.code).toBe('session_mismatch');
  });
});

describe('worker ask / resume', () => {
  beforeEach(() => {
    happyWorkerScenario();
    writeScenario();
  });

  it('fences a reused instance when its native attempt is superseded', async () => {
    const mb = mailbox(workerBinding());
    expect((await mb.ask('first question')).status).toBe('answered');
    scenario.dispatches.t1.id = 'replacement-attempt';
    writeScenario();
    const result = await mb.ask('must not publish on the old attempt');
    expect(result.status).toBe('fenced');
    expect(result.error?.code).toBe('dispatch_superseded');
    expect(mb.status().fenced).toMatchObject({ code: 'dispatch_superseded' });
  });

  it('blocks a mutation when the binding cannot verify, without reaching the mutation command', async () => {
    scenario.callerSessionId = null;
    writeScenario();
    const mb = mailbox(workerBinding());
    const r = await mb.ask('q?');
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('caller_unverified');
    expect(invocations('orchestration ask').length).toBe(0);
  });

  it('admits sessionless native panes but rechecks their current assignee before effects', async () => {
    scenario.callerSessionId = null;
    scenario.dispatches.t1.assignee_orca_session_id = null;
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('sessionless question')).status).toBe('answered');
    scenario.dispatches.t1.assignee_handle = 'another-pane';
    writeScenario();
    const rejected = await mb.ask('must not send');
    expect(rejected.status).toBe('blocked');
    expect(rejected.error?.code).toBe('terminal_mismatch');
    expect(invocations('orchestration ask')).toHaveLength(1);
  });

  it('returns answered with the native messageId', async () => {
    const mb = mailbox(workerBinding());
    const r = await mb.ask('which file owns X?');
    expect(r.status).toBe('answered');
    expect(r.messageId).toMatch(/^m_q_/);
    expect(r.answer).toBe('fixture answer');
  });


  it('leaves a durable pending question on native timeout and resumes the same messageId', async () => {
    scenario.commands.ask = { sequence: [{ mode: 'ok', timedOut: true, messageId: 'm_q_1' }, { mode: 'ok', answer: 'late answer' }] };
    writeScenario();
    const mb = mailbox(workerBinding());
    const r1 = await mb.ask('q?', undefined, 5_000);
    expect(r1.status).toBe('pending');
    expect(r1.messageId).toBe('m_q_1');

    const r2 = await mb.resume();
    expect(r2.status).toBe('answered');
    expect(r2.messageId).toBe('m_q_1');
    expect(r2.answer).toBe('late answer');
    const resumeArgs = invocations('orchestration ask')[1];
    expect(resumeArgs[resumeArgs.indexOf('--resume') + 1]).toBe('m_q_1');
    expect(mailbox(workerBinding()).status().pendingQuestion).toBeNull();
  });

  it('blocks ask options containing a comma; the native CSV list cannot preserve one option', async () => {
    const mb = mailbox(workerBinding());
    const r = await mb.ask('q?', ['yes', 'no, maybe']);
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('invalid_argument');
    expect(invocations('orchestration ask').length).toBe(0);
  });

  it('blocks a new ask while a durable pending question exists', async () => {
    scenario.commands.ask = { sequence: [{ mode: 'ok', timedOut: true, messageId: 'm_q_1' }] };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('pending');
    const again = await mb.ask('different?');
    expect(again.status).toBe('blocked');
    expect(again.error?.code).toBe('pending_question');
    expect(invocations('orchestration ask').length).toBe(1);
  });

  it('requires an explicit resume ID to match the durable pending question', async () => {
    scenario.commands.ask = { sequence: [{ mode: 'ok', timedOut: true, messageId: 'm_q_1' }] };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('pending');
    const wrong = await mb.resume('m_q_other');
    expect(wrong.status).toBe('blocked');
    expect(wrong.error?.code).toBe('pending_question_mismatch');
    // The mismatched ID never reached Orca; the pending question is intact.
    expect(invocations('orchestration ask').length).toBe(1);
    const pending = mb.status().pendingQuestion as { messageId?: string } | null;
    expect(pending?.messageId).toBe('m_q_1');
  });

  it('resume reconciles a proven prior question op, then targets its native ID', async () => {
    scenario.commands.ask = {
      sequence: [
        { mode: 'error', code: 'runtime_timeout', requestId: 'req_ask_1', withRequestId: true },
        { mode: 'ok', answer: 'late answer' },
      ],
    };
    scenario.commands.requestShow = {
      byRequest: { req_ask_1: { state: 'completed', receipt: { messageId: 'm_q_9', timedOut: true } } },
    };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('unknown');
    const r = await mb.resume();
    expect(r.status).toBe('answered');
    expect(r.messageId).toBe('m_q_9');
    const resumeArgs = invocations('orchestration ask')[1];
    expect(resumeArgs[resumeArgs.indexOf('--resume') + 1]).toBe('m_q_9');
    // The earlier lost ask is reconciled — a fresh ask is admissible again.
    expect((await mb.ask('follow-up?')).status).toBe('answered');
  });

  it('resume refuses to reconcile unrelated unresolved ops', async () => {
    scenario.commands.reply = { mode: 'error', code: 'runtime_timeout', requestId: 'req_rep_1', withRequestId: true };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.reply('m_q_1', 'an answer')).status).toBe('unknown');
    const r = await mb.resume();
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('unresolved_mutation');
    // The unrelated op was never probed by resume.
    expect(invocations('orchestration request-show').length).toBe(0);
  });

  it('does not retry a new question after an unknown response; further mutations block', async () => {
    scenario.commands.ask = { mode: 'garbage' };
    writeScenario();
    const mb = mailbox(workerBinding());
    const r1 = await mb.ask('q?');
    expect(r1.status).toBe('unknown');

    scenario.commands.ask = { mode: 'ok', answer: 'x' };
    writeScenario();
    const r2 = await mb.ask('different question');
    expect(r2.status).toBe('blocked');
    expect(r2.error?.code).toBe('unresolved_mutation');
    // Exactly one ask reached the transport: no silent retry happened.
    expect(invocations('orchestration ask').length).toBe(1);
  });

  it('blocks resume without a resumable pointer when none exists', async () => {
    const mb = mailbox(workerBinding());
    const r = await mb.resume();
    expect(r.status).toBe('blocked');
    expect(invocations('orchestration ask').length).toBe(0);
  });

  it('fences the whole binding on consumer_fenced and stops all later ops', async () => {
    scenario.commands.ask = { mode: 'fenced' };
    writeScenario();
    const mb = mailbox(workerBinding());
    const r1 = await mb.ask('q?');
    expect(r1.status).toBe('fenced');

    const asks = invocations('orchestration ask').length;
    const r2 = await mb.ask('again?');
    expect(r2.status).toBe('fenced');
    expect(r2.error?.code).toBe('consumer_fenced');
    const r3 = await mb.receive();
    expect(r3.status).toBe('fenced');
    expect(r3.error?.code).toBe('consumer_fenced');
    expect(invocations('orchestration ask').length).toBe(asks);
    expect(invocations('orchestration check').length).toBe(0);
  });

  it('rejects ask on a coordinator binding', async () => {
    const mb = mailbox(binding());
    const r = await mb.ask('q?');
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('role_not_permitted');
    expect(invocations('orchestration ask').length).toBe(0);
  });
});

describe('per-actor durable state', () => {
  beforeEach(() => {
    happyWorkerScenario();
    coordinatorScenario();
    writeScenario();
  });

  it('namespaces state per actor: another worker never shares pointers, fence, or journal', async () => {
    scenario.callerSessionId = 'sess_shared';
    delete scenario.dispatches.t1.assignee_orca_session_id;
    scenario.dispatches.t2 = {
      id: 'd2',
      run_id: 'run_1',
      task_id: 't2',
      status: 'dispatched',
      contract_version: 1,
      assignee_handle: 'w2',
      assignee_orca_session_id: 'sess_shared',
    };
    scenario.commands.ask = {
      sequence: [
        { mode: 'ok', timedOut: true, messageId: 'm_q_w1' },
        { mode: 'ok', answer: 'w2 answer' },
      ],
    };
    writeScenario();
    const w1 = mailbox(workerBinding());
    const w2 = mailbox(workerBinding({ terminal: 'w2', taskId: 't2', dispatchId: 'd2' }));
    expect((await w1.ask('w1?')).status).toBe('pending');
    expect((await w2.ask('w2?')).status).toBe('answered');

    const dirs = actorDirs();
    expect(dirs.length).toBe(2);
    expect(w2.status().pendingQuestion).toBeNull();
    const r3 = await w1.ask('another?');
    expect(r3.status).toBe('blocked');
    expect(r3.error?.code).toBe('pending_question');

    // Durable dirs/files are private.
    for (const d of dirs) {
      expect(fs.statSync(path.join(stateDir, d)).mode & 0o777).toBe(0o700);
      const state = actorFile(d, 'state.json');
      if (fs.existsSync(state)) expect(fs.statSync(state).mode & 0o777).toBe(0o600);
      const journal = actorFile(d, 'journal.jsonl');
      if (fs.existsSync(journal)) expect(fs.statSync(journal).mode & 0o777).toBe(0o600);
    }
  });

  it('keeps actor state across a restart of the same actor', async () => {
    scenario.commands.ask = { sequence: [{ mode: 'ok', timedOut: true, messageId: 'm_q_1' }] };
    writeScenario();
    const first = mailbox(workerBinding());
    expect((await first.ask('q?')).status).toBe('pending');
    // A new instance of the SAME actor sees the durable pending question.
    const restarted = mailbox(workerBinding());
    const pending = restarted.status().pendingQuestion as { messageId?: string } | null;
    expect(pending?.messageId).toBe('m_q_1');
    const blocked = await restarted.ask('new?');
    expect(blocked.status).toBe('blocked');
    expect(blocked.error?.code).toBe('pending_question');
  });

  it('blocks ops on corrupt durable state rather than silently resetting it', async () => {
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('answered');
    const dir = actorDirs()[0];
    fs.writeFileSync(actorFile(dir, 'state.json'), 'not json at all');
    const r = await mb.ask('again?');
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('state_corrupt');
    expect(typeof mb.status().storeError).toBe('string');
    expect(invocations('orchestration ask').length).toBe(1);
  });

  it('blocks ops on a corrupt journal line rather than dropping unknown intent', async () => {
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('answered');
    const dir = actorDirs()[0];
    const jf = actorFile(dir, 'journal.jsonl');
    fs.writeFileSync(jf, `${fs.readFileSync(jf, 'utf8')}GARBAGE-NOT-JSON\n`);
    const r = await mb.ask('again?');
    expect(r.status).toBe('blocked');
    expect(r.error?.code).toBe('state_corrupt');
  });
});

describe('coordinator receive / reply / processed / ack', () => {
  const delivery = {
    deliveryId: 'del_1',
    messages: [
      { id: 'm_q1', type: 'question', from_handle: 'w1', subject: 'approve?', body: 'may I?', run_id: 'run_1', to_handle: 'run:run_1', payload: '{"task_id":"t1","dispatch_id":"d1"}' },
      { id: 'm_ev', type: 'escalation', from_handle: 'w2', subject: 'blocked', body: 'x', run_id: 'run_1', to_handle: 'run:run_1', payload: null },
    ],
  };

  beforeEach(() => {
    coordinatorScenario();
    scenario.delivery = delivery;
    writeScenario();
  });

  it('returns the whole FIFO batch and replays it until ack', async () => {
    const mb = mailbox(binding());
    const r1 = await mb.receive();
    expect(r1.status).toBe('ok');
    expect(r1.delivery?.id).toBe('del_1');
    expect(r1.delivery?.messages.map((m) => m.id)).toEqual(['m_q1', 'm_ev']);

    // Second receive replays the same unacknowledged batch (native semantics).
    const r2 = await mb.receive();
    expect(r2.status).toBe('ok');
    expect(r2.delivery?.id).toBe('del_1');
    expect(r2.receipt?.replayed).toBe(true);
  });

  it('blocks ack while any batch message is unhandled, then acks the whole batch', async () => {
    const mb = mailbox(binding());
    await mb.receive();

    const early = await mb.ack();
    expect(early.status).toBe('blocked');
    expect(early.error?.code).toBe('unhandled_messages');
    expect(invocations('orchestration check').filter((a) => a.includes('--ack')).length).toBe(0);

    const evidence = path.join(tmp, 'evidence.txt');
    fs.writeFileSync(evidence, 'external handler finished');
    const bad = await mb.processed('m_q1', evidence);
    expect(bad.status).toBe('blocked');
    expect(bad.error?.code).toBe('question_requires_reply');

    const p = await mb.processed('m_ev', evidence);
    expect(p.status).toBe('ok');
    const still = await mb.ack();
    expect(still.status).toBe('blocked');

    const rep = await mb.reply('m_q1', 'yes, proceed');
    expect(rep.status).toBe('ok');

    const ack = await mb.ack();
    expect(ack.status).toBe('ok');
    const ackArgs = invocations('orchestration check').find((a) => a.includes('--ack'));
    expect(ackArgs?.[ackArgs.indexOf('--ack') + 1]).toBe('del_1');
    expect(mailbox(binding()).status().delivery).toBeNull();
  });

  it('blocks ack with no tracked delivery and never accepts a foreign delivery ID', async () => {
    const mb = mailbox(binding());
    const none = await mb.ack();
    expect(none.status).toBe('blocked');
    expect(none.error?.code).toBe('delivery_untracked');
    const foreign = await mb.ack('del_foreign');
    expect(foreign.status).toBe('blocked');
    expect(foreign.error?.code).toBe('delivery_untracked');

    await mb.receive();
    const wrong = await mb.ack('del_foreign');
    expect(wrong.status).toBe('blocked');
    expect(wrong.error?.code).toBe('delivery_mismatch');
    // No --ack ever reached the transport.
    expect(invocations('orchestration check').filter((a) => a.includes('--ack')).length).toBe(0);
  });

  it('recovers a lost tracked batch through native replay, never a blind ack', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    const dir = actorDirs()[0];
    fs.rmSync(path.join(stateDir, dir), { recursive: true, force: true });

    const mb2 = mailbox(binding());
    const blind = await mb2.ack();
    expect(blind.status).toBe('blocked');
    expect(blind.error?.code).toBe('delivery_untracked');

    const r = await mb2.receive();
    expect(r.status).toBe('ok');
    expect(r.delivery?.id).toBe('del_1');
    expect(r.receipt?.replayed).toBe(true);
  });

  it('fails closed on a batch with unrepresentable messages: no filtering, no ack', async () => {
    scenario.delivery = {
      deliveryId: 'del_bad',
      messages: [
        { id: 'm_ok', type: 'status', body: 'x' },
        { bogus: true },
      ],
    };
    writeScenario();
    const mb = mailbox(binding());
    const r = await mb.receive();
    expect(r.status).toBe('unknown');
    expect(r.error?.code).toBe('malformed_batch');
    const ackTry = await mb.ack('del_bad');
    expect(ackTry.status).toBe('blocked');
    expect(ackTry.error?.code).toBe('delivery_untracked');

    // The batch is untouched natively: once it is representable it replays whole.
    scenario.delivery = { deliveryId: 'del_bad', messages: [{ id: 'm_ok', type: 'status', body: 'x' }] };
    writeScenario();
    const r2 = await mb.receive();
    expect(r2.status).toBe('ok');
    expect(r2.delivery?.messages.map((m) => m.id)).toEqual(['m_ok']);
  });

  it('fails closed when the native count does not match the batch length', async () => {
    scenario.delivery = { deliveryId: 'del_cnt', messages: [{ id: 'm_1', type: 'status' }] };
    scenario.commands.check = { mode: 'ok', count: 2 };
    writeScenario();
    const mb = mailbox(binding());
    const r = await mb.receive();
    expect(r.status).toBe('unknown');
    expect(r.error?.code).toBe('malformed_batch');
    expect((await mb.ack('del_cnt')).status).toBe('blocked');
  });

  it('fails closed on a batch row without a native type: it cannot be processed or acked', async () => {
    // A typeless row must not be coerced into a status message — it could be
    // an unidentified question, so the whole batch is unrepresentable.
    scenario.delivery = {
      deliveryId: 'del_t',
      messages: [{ id: 'm_t', body: 'no type here' }],
    };
    writeScenario();
    const mb = mailbox(binding());
    const r = await mb.receive();
    expect(r.status).toBe('unknown');
    expect(r.error?.code).toBe('malformed_batch');
    const evidence = path.join(tmp, 'ev.txt');
    fs.writeFileSync(evidence, 'x');
    expect((await mb.processed('m_t', evidence)).error?.code).toBe('message_not_delivered');
    expect((await mb.ack('del_t')).error?.code).toBe('delivery_untracked');

    // Once the row is representable the untouched batch replays whole.
    scenario.delivery = { deliveryId: 'del_t', messages: [{ id: 'm_t', type: 'status', body: 'typed' }] };
    writeScenario();
    const r2 = await mb.receive();
    expect(r2.status).toBe('ok');
    expect(r2.delivery?.messages.map((m) => m.id)).toEqual(['m_t']);
  });

  it('rejects processed() for messages outside the current delivery or missing evidence', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    const evidence = path.join(tmp, 'e.txt');
    fs.writeFileSync(evidence, 'x');
    expect((await mb.processed('m_other', evidence)).error?.code).toBe('message_not_delivered');
    expect((await mb.processed('m_ev', path.join(tmp, 'missing.bin'))).error?.code).toBe('evidence_missing');
  });


  it('returns pending on an empty mailbox check', async () => {
    delete scenario.delivery;
    scenario.commands.check = { mode: 'empty' };
    writeScenario();
    const mb = mailbox(binding());
    const r = await mb.receive();
    expect(r.status).toBe('pending');
  });
});

describe('recovery via native request-show', () => {
  beforeEach(() => {
    happyWorkerScenario();
    writeScenario();
  });

  it('probes only the harvested native requestId and resolves a completed ask', async () => {
    scenario.commands.ask = { mode: 'error', code: 'runtime_timeout', requestId: 'req_native_1', withRequestId: true };
    writeScenario();
    const mb = mailbox(workerBinding());
    const r1 = await mb.ask('q?');
    expect(r1.status).toBe('unknown');

    scenario.commands.requestShow = { state: 'completed', receipt: { messageId: 'm_q_1', timedOut: true } };
    writeScenario();
    const r2 = await mb.recover();
    expect(r2.status).toBe('ok');
    const probe = invocations('orchestration request-show')[0];
    expect(probe[probe.indexOf('--request') + 1]).toBe('req_native_1');
    const pending = mb.status().pendingQuestion as { messageId?: string } | null;
    expect(pending?.messageId).toBe('m_q_1');
  });

  it('treats request-show absent as unproven: the op stays unresolved and keeps blocking', async () => {
    scenario.commands.ask = { mode: 'error', code: 'runtime_timeout', requestId: 'req_lost', withRequestId: true };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('unknown');

    scenario.commands.requestShow = { state: 'absent' };
    writeScenario();
    const r = await mb.recover();
    expect(r.status).toBe('unknown');
    expect(r.error?.code).toBe('recovery_incomplete');
    const again = await mb.ask('retry?');
    expect(again.status).toBe('blocked');
    expect(again.error?.code).toBe('unresolved_mutation');
  });

  it('never clears an unresolved op on a malformed or empty completed receipt', async () => {
    scenario.commands.ask = { mode: 'error', code: 'runtime_timeout', requestId: 'req_ask_1', withRequestId: true };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('unknown');

    scenario.commands.requestShow = { state: 'completed', receipt: {} };
    writeScenario();
    const r1 = await mb.recover();
    expect(r1.status).toBe('unknown');
    expect((await mb.ask('again?')).status).toBe('blocked');

    scenario.commands.requestShow = { state: 'completed', receipt: { messageId: 'm_q_9', timedOut: true } };
    writeScenario();
    const r2 = await mb.recover();
    expect(r2.status).toBe('ok');
    const pending = mb.status().pendingQuestion as { messageId?: string } | null;
    expect(pending?.messageId).toBe('m_q_9');
  });

  it('keeps unresolved ops without a native requestId blocked, and probes nothing for them', async () => {
    scenario.commands.ask = { mode: 'garbage' };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('unknown');
    const r = await mb.recover();
    expect(r.status).toBe('unknown');
    expect(invocations('orchestration request-show').length).toBe(0);
    // Unknown mutation intent must not disable the safe native replay channel.
    expect((await mb.receive()).status).toBe('pending');
    expect(mb.status().unresolvedOps).toEqual([
      expect.objectContaining({ kind: 'ask' }),
    ]);
    expect((await mb.ask('retry?')).status).toBe('blocked');
  });

  it('reports a still-pending native mutation as incomplete recovery', async () => {
    scenario.commands.ask = { mode: 'error', code: 'runtime_timeout', requestId: 'req_p', withRequestId: true };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('unknown');
    scenario.commands.requestShow = { state: 'pending' };
    writeScenario();
    const r = await mb.recover();
    expect(r.status).toBe('unknown');
    expect((await mb.ask('retry?')).status).toBe('blocked');
  });

  it('returns fenced without probing when the binding is fenced', async () => {
    scenario.commands.ask = { mode: 'fenced' };
    writeScenario();
    const mb = mailbox(workerBinding());
    expect((await mb.ask('q?')).status).toBe('fenced');
    const r = await mb.recover();
    expect(r.status).toBe('fenced');
    expect(invocations('orchestration request-show').length).toBe(0);
  });
});

describe('lost reply and ack receipts', () => {
  const delivery = {
    deliveryId: 'del_1',
    messages: [
      { id: 'm_q1', type: 'question', from_handle: 'w1', subject: 'approve?', body: 'may I?', run_id: 'run_1', payload: '{"task_id":"t1","dispatch_id":"d1"}' },
      { id: 'm_ev', type: 'escalation', from_handle: 'w2', subject: 'blocked', body: 'x', run_id: 'run_1', payload: null },
    ],
  };

  beforeEach(() => {
    coordinatorScenario();
    scenario.delivery = delivery;
    writeScenario();
  });

  it('recovers a lost reply receipt: completed marks the question handled so the batch can ack', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    const evidence = path.join(tmp, 'ev.txt');
    fs.writeFileSync(evidence, 'x');
    await mb.processed('m_ev', evidence);

    scenario.commands.reply = { mode: 'error', code: 'runtime_timeout', requestId: 'req_reply_1', withRequestId: true };
    writeScenario();
    expect((await mb.reply('m_q1', 'yes')).status).toBe('unknown');
    // The unproven reply blocks the ack too — nothing is assumed handled.
    expect((await mb.ack()).status).toBe('blocked');

    scenario.commands.requestShow = { byRequest: { req_reply_1: { state: 'completed', receipt: { question: 'm_q1' } } } };
    writeScenario();
    const r = await mb.recover();
    expect(r.status).toBe('ok');
    expect((await mb.ack()).status).toBe('ok');
    expect(mailbox(binding()).status().delivery).toBeNull();
  });

  it('proves a lost-but-landed ack consumed via fresh replay showing the batch gone', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    const evidence = path.join(tmp, 'ev.txt');
    fs.writeFileSync(evidence, 'x');
    await mb.processed('m_ev', evidence);
    await mb.reply('m_q1', 'yes');

    // The ack lands natively (fixture applies it), then the receipt is lost.
    scenario.commands.check = {
      sequence: [
        { mode: 'error', code: 'runtime_timeout', requestId: 'req_ack_1', withRequestId: true },
        { mode: 'ok' },
      ],
    };
    scenario.commands.requestShow = { state: 'absent' };
    writeScenario();
    expect((await mb.ack()).status).toBe('unknown');

    const r = await mb.recover();
    expect(r.status).toBe('ok');
    expect(mb.status().delivery).toBeNull();
  });

  it('keeps a lost ack unresolved while the same batch is still outstanding, then admits the retry', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    const evidence = path.join(tmp, 'ev.txt');
    fs.writeFileSync(evidence, 'x');
    await mb.processed('m_ev', evidence);
    await mb.reply('m_q1', 'yes');

    // applyAck:false — the ack never landed; the batch stays outstanding.
    scenario.commands.check = {
      sequence: [
        { mode: 'error', code: 'runtime_timeout', requestId: 'req_ack_x', withRequestId: true, applyAck: false },
        { mode: 'ok' },
      ],
    };
    writeScenario();
    expect((await mb.ack()).status).toBe('unknown');

    // Fresh replay shows the SAME batch: consumption is still unproven.
    const r = await mb.recover();
    expect(r.status).toBe('unknown');
    const r2 = await mb.ack();
    expect(r2.status).toBe('ok');
    expect(mb.status().delivery).toBeNull();
  });
});

describe('durable pointers and privacy', () => {
  it('persists pending question and delivery pointers in private per-actor files, without payloads', async () => {
    happyWorkerScenario();
    coordinatorScenario();
    // Coordinator verify cross-checks run-current because the fixture
    // reports a caller session for the worker.
    scenario.currentRunId = 'run_1';
    scenario.commands.ask = { mode: 'ok', timedOut: true, messageId: 'm_q_7' };
    scenario.delivery = {
      deliveryId: 'del_9',
      messages: [{ id: 'm_x', type: 'status', body: 'SECRET_BODY_123', subject: 's', run_id: 'run_1' }],
    };
    writeScenario();

    const mb1 = mailbox(workerBinding());
    const p = await mb1.ask('q?');
    expect(p.status).toBe('pending');

    const mb2 = mailbox(binding());
    const d = await mb2.receive();
    expect(d.status).toBe('ok');

    const dirs = actorDirs();
    expect(dirs.length).toBe(2);
    const raws = dirs.map((dir) => fs.readFileSync(actorFile(dir, 'state.json'), 'utf8'));
    const workerRaw = raws.find((r) => r.includes('m_q_7'));
    const coordRaw = raws.find((r) => r.includes('del_9'));
    expect(workerRaw).toBeDefined();
    expect(coordRaw).toBeDefined();
    expect(coordRaw).not.toContain('SECRET_BODY_123');

    const status = mb2.status();
    expect(JSON.stringify(status)).not.toContain('SECRET_BODY_123');
    const pending = mailbox(workerBinding()).status().pendingQuestion as { messageId?: string } | null;
    expect(pending?.messageId).toBe('m_q_7');
  });

});

describe('receipt consumption proof and native probe fencing', () => {
  const delivery = {
    deliveryId: 'del_1',
    messages: [
      { id: 'm_q1', type: 'question', from_handle: 'w1', subject: 'approve?', body: 'may I?', run_id: 'run_1', payload: '{"task_id":"t1","dispatch_id":"d1"}' },
      { id: 'm_ev', type: 'escalation', from_handle: 'w2', subject: 'blocked', body: 'x', run_id: 'run_1', payload: null },
    ],
  };

  beforeEach(() => {
    coordinatorScenario();
    scenario.delivery = delivery;
    writeScenario();
  });

  /** Typed view of the durable tracked-delivery pointer. */
  function trackedDeliveryId(mb: OrcaMailbox): string | null {
    const d = mb.status().delivery as { deliveryId?: string } | null;
    return d?.deliveryId ?? null;
  }

  async function handleBatch(mb: OrcaMailbox): Promise<void> {
    const evidence = path.join(tmp, 'ev.txt');
    fs.writeFileSync(evidence, 'x');
    for (const m of delivery.messages) {
      const r = m.type === 'question' ? await mb.reply(m.id, 'yes') : await mb.processed(m.id, evidence);
      expect(r.status).toBe('ok');
    }
  }

  it('a check receipt without a batch view is not an observed empty queue and keeps tracked state', async () => {
    const mb = mailbox(binding());
    await mb.receive();

    scenario.commands.check = {
      sequence: [
        { result: { timedOut: false } }, // shapeless: absent messages proves nothing
        { mode: 'ok' },
      ],
    };
    writeScenario();
    const r = await mb.receive();
    expect(r.status).toBe('unknown');
    expect(r.error?.code).toBe('malformed_batch');
    // The tracked batch is preserved; the next check replays it intact.
    expect(trackedDeliveryId(mb)).toBe('del_1');
    const r2 = await mb.receive();
    expect(r2.status).toBe('ok');
    expect(r2.delivery?.id).toBe('del_1');
  });

  it('a shapeless ack receipt leaves the ack unresolved with the batch kept until replay proves consumption', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    await handleBatch(mb);

    scenario.commands.check = {
      sequence: [
        // applyAck:false — the ack never landed; the receipt that reached us
        // is also not a faithful batch view, so nothing proves consumption.
        { result: {}, applyAck: false },
        { mode: 'ok' },
      ],
    };
    writeScenario();
    const a = await mb.ack();
    expect(a.status).toBe('unknown');
    expect(a.error?.code).toBe('malformed_batch');

    // Unproven intent blocks other mutations; the tracked delivery survives.
    expect((await mb.reply('m_q1', 'again')).error?.code).toBe('unresolved_mutation');
    expect(trackedDeliveryId(mb)).toBe('del_1');

    // The safe replay reconciles: same batch observed → still unresolved.
    const rec1 = await mb.recover();
    expect(rec1.status).toBe('unknown');
    expect(rec1.error?.code).toBe('recovery_incomplete');
    expect(trackedDeliveryId(mb)).toBe('del_1');

    // The retry path targets the same tracked batch and now proves consumption.
    const a2 = await mb.ack();
    expect(a2.status).toBe('ok');
    expect(mb.status().delivery).toBeNull();
  });

  it('an ack receipt replaying the same batch — even timed out or mis-acknowledged — proves nothing', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    await handleBatch(mb);

    scenario.commands.check = {
      sequence: [
        {
          // applyAck is not overridden, so the ack lands natively; the
          // conflicting/wrong receipt must still not resolve the intent.
          result: {
            deliveryId: 'del_1',
            messages: delivery.messages,
            count: 2,
            replayed: true,
            acknowledged: 'del_other',
            timedOut: true,
            mutation: { requestId: 'req_ack_bad' },
          },
        },
        { mode: 'ok' },
      ],
    };
    writeScenario();
    const a = await mb.ack();
    expect(a.status).toBe('unknown');
    expect(a.error?.code).toBe('ack_unproven');
    expect(trackedDeliveryId(mb)).toBe('del_1');
    expect((await mb.reply('m_q1', 'again')).error?.code).toBe('unresolved_mutation');

    // Recovery's fresh check observes the queue after the landed ack.
    const rec = await mb.recover();
    expect(rec.status).toBe('ok');
    expect(mb.status().delivery).toBeNull();
  });

  it('accepts a matching acknowledged field even when the receipt reports a wait timeout', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    await handleBatch(mb);

    scenario.commands.check = {
      sequence: [
        { result: { acknowledged: 'del_1', deliveryId: null, messages: [], count: 0, timedOut: true } },
      ],
    };
    writeScenario();
    const a = await mb.ack();
    expect(a.status).toBe('ok');
    expect(mb.status().delivery).toBeNull();
  });

  it('surfaces the next batch delivered inline in the ack receipt', async () => {
    scenario.deliveries = [
      { deliveryId: 'del_2', messages: [{ id: 'm_n1', type: 'note', body: 'next batch', run_id: 'run_1' }] },
    ];
    writeScenario();
    const mb = mailbox(binding());
    await mb.receive();
    await handleBatch(mb);

    const a = await mb.ack();
    expect(a.status).toBe('ok');
    expect(a.delivery?.id).toBe('del_2');
    expect(a.delivery?.messages.map((m) => m.id)).toEqual(['m_n1']);
    expect(trackedDeliveryId(mb)).toBe('del_2');
  });

  it('a malformed check inside recover() keeps the tracked batch and the unproven ack', async () => {
    const mb = mailbox(binding());
    await mb.receive();
    await handleBatch(mb);

    scenario.commands.check = {
      sequence: [
        // The ack never lands natively (applyAck:false) and its receipt is lost.
        { mode: 'error', code: 'runtime_timeout', requestId: 'req_ack_lost', withRequestId: true, applyAck: false },
        // Recovery's fresh check gets a shapeless receipt: no proof either way.
        { result: {} },
      ],
    };
    writeScenario();
    expect((await mb.ack()).status).toBe('unknown');

    const rec = await mb.recover();
    expect(rec.status).toBe('unknown');
    expect(rec.error?.code).toBe('recovery_incomplete');
    expect(trackedDeliveryId(mb)).toBe('del_1');
  });

  it('persists a fenced verdict from a probe and keeps fencing after the backend is healthy', async () => {
    happyWorkerScenario();
    scenario.commands.dispatchShow = { sequence: [{ mode: 'fenced' }, { mode: 'ok' }] };
    writeScenario();
    const mb = mailbox(workerBinding());

    const r1 = await mb.ask('q?');
    expect(r1.status).toBe('fenced');
    expect(r1.error?.code).toBe('consumer_fenced');
    expect(mb.status().fenced).toMatchObject({ code: 'consumer_fenced' });
    expect(invocations('orchestration ask').length).toBe(0);

    // The backend is healthy again, but the recorded fence remains the
    // authority: the op never reaches another probe or mutation.
    const r2 = await mb.ask('q2?');
    expect(r2.status).toBe('fenced');
    expect(r2.error?.code).toBe('consumer_fenced');
    expect(invocations('orchestration ask').length).toBe(0);
    expect(invocations('orchestration dispatch-show').length).toBe(1);
  });

  it('does not persist a transient probe failure', async () => {
    happyWorkerScenario();
    scenario.commands.dispatchShow = { sequence: [{ mode: 'error', code: 'runtime_timeout' }, { mode: 'ok' }] };
    writeScenario();
    const mb = mailbox(workerBinding());

    const r1 = await mb.ask('q?');
    expect(r1.status).toBe('blocked');
    expect(r1.error?.code).toBe('dispatch_unverified');
    expect(mb.status().fenced).toBeNull();

    const r2 = await mb.ask('q?');
    expect(r2.status).toBe('answered');
  });
});
