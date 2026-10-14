#!/usr/bin/env node
// Fake `orca` executable for tests. Implements the real CLI receipt protocol:
// a single JSON envelope on stdout shaped {id, ok, result|error, _meta:{runtimeId}}.
// Behavior is driven by FAKE_ORCA_SCENARIO (a JSON file) and replay/sequence
// state is kept in fixture-state.json next to it, so deliveries replay until
// --ack exactly like the native FIFO mailbox. Every invocation appends its
// argv to the file named by scenario.log so tests can inspect the protocol.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const scenarioPath = process.env.FAKE_ORCA_SCENARIO;
if (!scenarioPath) {
  console.error('FAKE_ORCA_SCENARIO not set');
  process.exit(64);
}
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
const statePath = path.join(path.dirname(scenarioPath), 'fixture-state.json');
const state = fs.existsSync(statePath)
  ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
  : { seq: {}, replay: false, batchIndex: 0 };
const saveState = () => fs.writeFileSync(statePath, JSON.stringify(state));

const argv = process.argv.slice(2);
if (scenario.log) fs.appendFileSync(scenario.log, `${JSON.stringify(argv)}\n`);

const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i += 1) {
  const t = argv[i];
  if (t === '--json') continue;
  if (t.startsWith('--')) {
    const eq = t.indexOf('=');
    if (eq >= 0) flags[t.slice(2, eq)] = t.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[t.slice(2)] = argv[++i];
    else flags[t.slice(2)] = true;
  } else pos.push(t);
}
const command = pos.join(' ');
const emit = (result) => {
  process.stdout.write(`${JSON.stringify({ id: randomUUID(), ok: true, result, _meta: { runtimeId: 'rt-fixture' } })}\n`);
  process.exit(0);
};
const fail = (code, message, data) => {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  process.stdout.write(`${JSON.stringify({ id: randomUUID(), ok: false, error, _meta: { runtimeId: 'rt-fixture' } })}\n`);
  process.exit(0);
};
const nextSeq = (name) => {
  state.seq[name] = (state.seq[name] ?? 0) + 1;
  saveState();
  return state.seq[name];
};

const behavior = (name, fallback) => {
  const spec = scenario.commands?.[name];
  if (spec === undefined) return fallback;
  if (spec.sequence) {
    const i = Math.min(state.seq[name] ?? 0, spec.sequence.length - 1);
    const picked = spec.sequence[i];
    nextSeq(name);
    return picked;
  }
  return spec;
};

// Read-only probe commands have no mutation receipt; error/fenced/blocked
// modes surface as an ok:false envelope with the scenario's code verbatim.
const probeFail = (spec) => {
  if (spec.mode === 'fenced' || spec.mode === 'error' || spec.mode === 'blocked') {
    const code = spec.code ?? (spec.mode === 'fenced' ? 'consumer_fenced' : spec.mode === 'blocked' ? 'invalid_argument' : 'runtime_timeout');
    fail(code, spec.message ?? `fixture ${code}`);
    return true;
  }
  return false;
};

const runMutation = async (name, okResult, resolvedSpec) => {
  const spec = resolvedSpec ?? behavior(name, { mode: 'ok' });
  const mode = spec.mode ?? 'ok';
  if (mode === 'sleep') {
    await new Promise((r) => setTimeout(r, spec.sleepMs ?? 60_000));
    emit({ ...okResult(spec), mutation: { requestId: spec.requestId ?? `req_${name}_${nextSeq(`${name}r`)}` } });
    return;
  }
  if (mode === 'garbage') {
    process.stdout.write('not json at all\n');
    process.exit(0);
  }
  if (mode === 'crash') {
    process.stderr.write(spec.stderr ?? 'simulated transport failure\n');
    process.exit(spec.exitCode ?? 3);
  }
  if (mode === 'error' || mode === 'fenced' || mode === 'blocked') {
    const code = spec.code ?? (mode === 'fenced' ? 'consumer_fenced' : 'invalid_argument');
    const data = spec.withRequestId !== false ? { orchestrationRequestId: spec.requestId ?? `req_${name}_${nextSeq(`${name}r`)}` } : undefined;
    fail(code, spec.message ?? `fixture ${code}`, data);
    return;
  }
  emit({ ...okResult(spec), mutation: { requestId: spec.requestId ?? `req_${name}_${nextSeq(`${name}r`)}` } });
};

const currentDelivery = () => {
  const batches = [scenario.delivery, ...(scenario.deliveries ?? [])].filter(Boolean);
  return batches[state.batchIndex] ?? null;
};

const main = async () => {
  switch (command) {
    case 'status': {
      const spec = behavior('status', { mode: 'ok' });
      if (spec.mode === 'garbage') { process.stdout.write('??\n'); process.exit(0); }
      if (spec.mode === 'crash') { process.stderr.write('down\n'); process.exit(3); }
      if (probeFail(spec)) return;
      const result = { runtime: { state: 'ready', reachable: true, runtimeId: 'rt-fixture' } };
      if (scenario.callerSessionId !== null && scenario.callerSessionId !== undefined) {
        result.caller = { orcaSessionId: scenario.callerSessionId };
      }
      emit(result);
      return;
    }
    case 'orchestration run-show': {
      const spec = behavior('runShow', { mode: 'ok' });
      if (probeFail(spec)) return;
      const run = scenario.runs?.[flags.id];
      if (!run) { fail('run_not_found', `Run ${flags.id} was not found.`); return; }
      emit({ run });
      return;
    }
    case 'orchestration run-current': {
      const spec = behavior('runCurrent', { mode: 'ok' });
      if (probeFail(spec)) return;
      emit({ run: scenario.currentRunId ? { id: scenario.currentRunId } : null });
      return;
    }
    case 'orchestration dispatch-show': {
      const spec = behavior('dispatchShow', { mode: 'ok' });
      if (probeFail(spec)) return;
      emit({ dispatch: scenario.dispatches?.[flags.task] ?? null });
      return;
    }
    case 'orchestration ask': {
      await runMutation('ask', (spec) => {
        const messageId = flags.resume ?? spec.messageId ?? `m_q_${nextSeq('q')}`;
        if (spec.mode === 'timeout' || spec.timedOut === true) {
          return { accepted: true, answer: null, messageId, threadId: messageId, timedOut: true, cancelled: false, connectionLost: false, timeoutMs: Number(flags['timeout-ms']) || 0 };
        }
        return { answer: spec.answer ?? 'fixture answer', messageId, answerMessageId: `m_a_${messageId}`, threadId: messageId, timedOut: false, cancelled: false, connectionLost: false, timeoutMs: Number(flags['timeout-ms']) || 0 };
      });
      return;
    }
    case 'orchestration check': {
      // Resolve the check spec ONCE so sequence specs are consumed once.
      const spec = behavior('check', { mode: 'ok' });
      if (flags.ack !== undefined) {
        const delivery = currentDelivery();
        const replayedId = state.replayedDeliveryId ?? delivery?.deliveryId;
        if (replayedId !== flags.ack) {
          fail('invalid_argument', `Delivery ${flags.ack} is not the outstanding batch.`);
          return;
        }
        if (spec.applyAck !== false) {
          // The ack lands BEFORE the response is produced: an error/garbage
          // spec here means "ack applied, receipt lost" — unless applyAck is
          // false, which means the ack never landed and the batch stays
          // outstanding for replay.
          state.replay = false;
          state.replayedDeliveryId = undefined;
          state.acked = flags.ack;
          if (scenario.deliveries && state.batchIndex < scenario.deliveries.length) state.batchIndex += 1;
          saveState();
        }
      }
      if (spec.mode === 'empty' || spec.mode === 'pending') {
        emit({ deliveryId: null, messages: [], count: 0, timedOut: !!flags.wait, cancelled: false, connectionLost: false, mutation: { requestId: `req_check_${nextSeq('checkr')}` } });
        return;
      }
      if (spec.result !== undefined) {
        // Verbatim receipt body: models deviant wire shapes (shapeless
        // receipts, wrong acknowledged IDs, conflicting fields). If the spec
        // lacks `messages` the receipt is intentionally not a faithful batch.
        emit({ mutation: { requestId: `req_check_${nextSeq('checkr')}` }, ...spec.result });
        return;
      }
      if (spec.mode !== 'ok') {
        await runMutation('check', () => ({}), spec);
        return;
      }
      const delivery = currentDelivery();
      if (!delivery || state.replay === false && state.acked === delivery.deliveryId) {
        emit({ deliveryId: null, messages: [], count: 0, timedOut: !!flags.wait, cancelled: false, connectionLost: false, mutation: { requestId: `req_check_${nextSeq('checkr')}` } });
        return;
      }
      const replayed = state.replay === true && state.replayedDeliveryId === delivery.deliveryId;
      state.replay = true;
      state.replayedDeliveryId = delivery.deliveryId;
      saveState();
      emit({
        deliveryId: delivery.deliveryId,
        messages: delivery.messages,
        count: spec.count !== undefined ? spec.count : delivery.messages.length,
        replayed,
        acknowledged: flags.ack !== undefined ? flags.ack : null,
        timedOut: false,
        cancelled: false,
        connectionLost: false,
        mutation: { requestId: `req_check_${nextSeq('checkr')}` },
      });
      return;
    }
    case 'orchestration reply': {
      await runMutation('reply', () => ({
        message: { id: `m_r_${nextSeq('r')}` },
        question: flags.id,
        duplicate: false,
      }));
      return;
    }
    case 'orchestration request-show': {
      const all = scenario.commands?.requestShow;
      // Either a single spec or a per-requestId map, so one test can recover
      // several unresolved ops with distinct outcomes.
      const spec = all && all.byRequest !== undefined
        ? (all.byRequest[flags.request] ?? { state: 'absent' })
        : (all ?? { state: 'absent' });
      const result = { requestId: flags.request, state: spec.state ?? 'absent' };
      if (spec.receipt) result.receipt = spec.receipt;
      emit(result);
      return;
    }
    default: {
      process.stderr.write(`fake-orca: unhandled command ${JSON.stringify(command)}\n`);
      process.exit(64);
    }
  }
};

await main();
