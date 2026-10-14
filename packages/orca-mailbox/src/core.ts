import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type {
  Binding,
  CoreOptions,
  MailDelivery,
  MailMessage,
  MailboxResult,
} from './types.js';
import { invokeOrca, type TransportVerdict } from './transport.js';
import {
  MailboxStore,
  isRecord,
  type DeliveryMessagePointer,
  type JournalEntry,
  type MailboxState,
  type OpKind,
  type OpOutcome,
} from './store.js';

/**
 * Orca-backed mailbox core. Orca native question/reply/FIFO Delivery is the
 * authority; this class only records durable pointers (message IDs, delivery
 * IDs, mutation request IDs, fencing) and enforces local invariants:
 *
 *  - Every mutation and recovery verifies the current NATIVE binding; mutable
 *    attempt authority is never cached across operations.
 *  - Durable state is namespaced per actor: a stable hash of the binding
 *    identity (role/runId/terminal/taskId/dispatchId) below the caller's
 *    stateDir. A restarted same-actor session keeps its pointers; another
 *    actor can never share them.
 *  - Mutations are journaled BEFORE spawn. Native request IDs are recorded
 *    only when an actual receipt carries one; recover() can only act on
 *    proven native identity. request-show 'absent' is NOT proof of
 *    non-effect: the op stays unresolved and blocks admission.
 *  - A lost/timeout/unparseable response is `unknown` and blocks further
 *    mutations until recover() proves an outcome. A new question is never
 *    retried after an unknown response; while a durable pendingQuestion
 *    exists, ask is blocked and resume must target that exact ID.
 *  - A consuming check returns the whole FIFO batch; a batch that cannot be
 *    represented faithfully fails closed (nothing filtered, never acked).
 *    ack requires a tracked batch and the exact delivery ID; recovery from
 *    state loss goes through native replay, never a blind ack.
 *  - consumer_fenced permanently fences this binding: no further ops.
 *  - Durable state stores pointers only — never bodies, specs, answers.
 */

const DEFAULT_ASK_TIMEOUT_MS = 600_000;
const PROCESS_MARGIN_MS = 60_000;
const NATIVE_WAIT_CAP_MS = 1_800_000; // native wait caps at 1.8e6 ms
const MAX_PROCESS_MS = NATIVE_WAIT_CAP_MS + PROCESS_MARGIN_MS;

/**
 * Routing extras scoped to read commands: --pairing-code/--environment are
 * global flags valid on any command, while --dispatch-capability/--to are
 * meaningful only on mutation argv. Returns a NEW array, never the binding's.
 */
function readExtras(binding: Binding): string[] {
  const extra = binding.extraArgs ?? [];
  const out: string[] = [];
  for (let i = 0; i < extra.length; i += 1) {
    const token = extra[i];
    const name = token.startsWith('--') ? token.split('=', 1)[0] : '';
    if (name === '--pairing-code' || name === '--environment') {
      out.push(token);
      if (!token.includes('=') && i + 1 < extra.length) out.push(extra[++i]);
    }
  }
  return out;
}

/** Drop flags a command does not accept (native reply accepts neither --to nor --dispatch-capability). */
function withoutFlags(extra: string[] | undefined, denied: Record<string, true>): string[] {
  if (!extra || extra.length === 0) return [];
  const out: string[] = [];
  for (let i = 0; i < extra.length; i += 1) {
    const token = extra[i];
    const name = token.startsWith('--') ? token.split('=', 1)[0] : '';
    if (denied[name]) {
      if (!token.includes('=') && i + 1 < extra.length) i += 1;
      continue;
    }
    out.push(token);
  }
  return out;
}

/** Routing/capability flags the live Orca preamble may carry. Passed verbatim. */
const EXTRA_ARG_FLAGS: Record<string, true> = {
  '--dispatch-capability': true,
  '--pairing-code': true,
  '--environment': true,
  '--to': true,
};

function err(code: string, message: string): { code: string; message: string } {
  return { code, message };
}

function storeFailure(e: unknown): MailboxResult {
  return {
    status: 'blocked',
    error: err('state_corrupt', e instanceof Error ? e.message : String(e)),
  };
}

function fencedResult(fenced: { code: string; since: string }): MailboxResult {
  return {
    status: 'fenced',
    error: err(fenced.code, `binding is fenced since ${fenced.since}; old authority stopped`),
  };
}

function unresolvedResult(op: string, entries: JournalEntry[]): MailboxResult {
  return {
    status: 'blocked',
    error: err(
      'unresolved_mutation',
      `unresolved mutation(s) ${entries.map((e) => `${e.kind}:${e.requestId ?? e.opId}`).join(', ')} block ${op}; run recover()`,
    ),
  };
}

export const ENV_STATE = 'INTEC_ORCA_MAILBOX_STATE';

/** CLI and SDK adapters use the same root; core namespaces each actor below it. */
export function resolveMailboxStateRoot(explicit?: string): string {
  return path.resolve(explicit ?? process.env[ENV_STATE] ?? path.join(homedir(), '.orca-mailbox'));
}

/**
 * Validate untrusted binding input. Throws on any violation: malformed
 * schema, non-absolute executable/cwd, empty native IDs, a worker binding
 * without Task+Dispatch, or extraArgs carrying anything outside the
 * routing/capability allowlist (identity flags like --from are never extra —
 * they come from the binding itself).
 */
export function validateBinding(input: unknown): Binding {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('binding must be an object');
  }
  const b = input as Record<string, unknown>;
  const need = (cond: boolean, what: string): void => {
    if (!cond) throw new Error(`invalid binding: ${what}`);
  };
  need(b.schemaVersion === 1, 'schemaVersion must be 1');
  need(b.role === 'coordinator' || b.role === 'worker', 'role must be coordinator|worker');
  const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  need(nonEmpty(b.orca), 'orca must be a non-empty executable path');
  need(path.isAbsolute(b.orca as string), 'orca must be an absolute path');
  need(fs.existsSync(b.orca as string), 'orca executable does not exist');
  need(nonEmpty(b.cwd), 'cwd must be non-empty');
  need(path.isAbsolute(b.cwd as string), 'cwd must be an absolute path');
  try {
    need(fs.statSync(b.cwd as string).isDirectory(), 'cwd must be a directory');
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('invalid binding')) throw e;
    throw new Error('invalid binding: cwd must be a directory');
  }
  need(nonEmpty(b.runId), 'runId must be a non-empty native ID');
  need(nonEmpty(b.terminal), 'terminal must be a non-empty handle');
  if (b.role === 'worker') {
    need(nonEmpty(b.taskId), 'worker binding requires taskId');
    need(nonEmpty(b.dispatchId), 'worker binding requires dispatchId');
  }
  if (b.taskId !== undefined) need(nonEmpty(b.taskId), 'taskId must be a non-empty native ID');
  if (b.dispatchId !== undefined) need(nonEmpty(b.dispatchId), 'dispatchId must be a non-empty native ID');
  if (b.runtime !== undefined) need(b.runtime === 'pi' || b.runtime === 'omp' || b.runtime === 'codex' || b.runtime === 'claude', 'runtime must be pi|omp|codex|claude');

  const extraArgs = b.extraArgs;
  if (extraArgs !== undefined) {
    need(Array.isArray(extraArgs), 'extraArgs must be an array of strings');
    let expectsValue = false;
    for (const token of extraArgs as unknown[]) {
      need(typeof token === 'string' && token.length > 0, 'extraArgs tokens must be non-empty strings');
      const t = token as string;
      if (expectsValue) {
        need(!t.startsWith('--'), 'extraArgs flag missing its value');
        expectsValue = false;
        continue;
      }
      if (t.startsWith('--')) {
        const eq = t.indexOf('=');
        const name = eq >= 0 ? t.slice(0, eq) : t;
        need(EXTRA_ARG_FLAGS[name] === true, `extraArgs flag ${name} is not in the routing/capability allowlist`);
        if (eq < 0) expectsValue = true;
      } else {
        need(false, 'extraArgs contains a bare token instead of an allowlisted flag');
      }
    }
    need(!expectsValue, 'extraArgs ends with a flag missing its value');
  }

  return {
    schemaVersion: 1,
    role: b.role as Binding['role'],
    orca: b.orca as string,
    cwd: b.cwd as string,
    runId: b.runId as string,
    terminal: b.terminal as string,
    ...(b.taskId !== undefined ? { taskId: b.taskId as string } : {}),
    ...(b.dispatchId !== undefined ? { dispatchId: b.dispatchId as string } : {}),
    ...(b.runtime !== undefined ? { runtime: b.runtime as Binding['runtime'] } : {}),
    ...(extraArgs !== undefined ? { extraArgs: [...(extraArgs as string[])] } : {}),
  };
}

function callerSessionId(result: Record<string, unknown>): string | null {
  const caller = result.caller;
  if (!isRecord(caller)) return null;
  const id = caller.orcaSessionId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function strField(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * A fenced verdict from a scoped verifyBinding probe is authoritative on its
 * own: propagate the native code/message verbatim instead of downgrading it
 * to a probe-local error. Transient (non-fenced) probe failures keep their
 * existing verdict and are never persisted as fencing.
 */
function probeFencedResult(verdict: TransportVerdict): MailboxResult | null {
  if (verdict.kind !== 'fenced') return null;
  return { status: 'fenced', error: err(verdict.code, verdict.message) };
}

/**
 * Native binding verification. Scoped, read-only probes only:
 *   status            — runtime reachable + caller identity when Orca sees one
 *   run-show          — named Run exists and is not legacy
 *   dispatch-show     — worker Task has this exact active Dispatch
 *   run-current       — coordinator cross-check, only when caller identity exists
 *
 * Coordinator: the binding's terminal must equal the Run's coordinator_handle;
 * running outside Orca (no caller) is legitimate — native commands enforce
 * scope and fencing remains the authority.
 * Worker: the current Dispatch must be active and owned by this terminal.
 * If its assignee has a reported session, the caller must resolve and match.
 * Sessionless Pi/OMP panes use the same native scope enforcement as coordinators;
 * read-only binding checks do not independently authenticate those callers.
 * Legacy or unknown shapes never verify.
 */
export async function verifyBinding(binding: Binding, signal?: AbortSignal): Promise<MailboxResult> {
  const cwd = binding.cwd;
  const noExtras = { cwd, timeoutMs: 30_000, extraArgs: readExtras(binding), signal };

  const status = await invokeOrca(binding, ['status'], noExtras);
  if (status.verdict.kind !== 'ok') {
    const fenced = probeFencedResult(status.verdict);
    if (fenced !== null) return fenced;
    return { status: 'unknown', error: err('runtime_unreachable', 'orca status did not return a usable receipt') };
  }
  const session = callerSessionId(status.verdict.result);

  const runShow = await invokeOrca(binding, ['orchestration', 'run-show', '--id', binding.runId], noExtras);
  if (runShow.verdict.kind !== 'ok') {
    const fenced = probeFencedResult(runShow.verdict);
    if (fenced !== null) return fenced;
    const code = runShow.verdict.kind === 'blocked' ? runShow.verdict.code : 'run_unverified';
    return { status: 'blocked', error: err(code, `Run ${binding.runId} could not be shown`) };
  }
  const run = runShow.verdict.result.run;
  if (!isRecord(run)) {
    return { status: 'unknown', error: err('receipt_incomplete', 'run-show receipt carried no run') };
  }
  if (run.legacy === 1 || run.legacy === true) {
    return { status: 'blocked', error: err('legacy_run', `Run ${binding.runId} is legacy inspect-only`) };
  }

  if (binding.role === 'coordinator') {
    const coordinatorHandle = strField(run, 'coordinator_handle');
    if (coordinatorHandle === null) {
      return { status: 'blocked', error: err('coordinator_unbound', `Run ${binding.runId} has no bound coordinator to match`) };
    }
    if (coordinatorHandle !== binding.terminal) {
      return {
        status: 'blocked',
        error: err('terminal_mismatch', 'binding terminal does not match the Run coordinator identity'),
      };
    }
    // When Orca resolves a caller session, cross-check the caller's bound Run
    // names exactly this Run. Outside Orca there is no caller: native scope
    // enforcement (and fencing) remains the authority.
    if (session !== null) {
      const current = await invokeOrca(binding, ['orchestration', 'run-current'], noExtras);
      if (current.verdict.kind !== 'ok') {
        const fenced = probeFencedResult(current.verdict);
        if (fenced !== null) return fenced;
        return { status: 'unknown', error: err('run_current_unverified', 'run-current did not return a usable receipt') };
      }
      const currentRun = current.verdict.result.run;
      const currentId = isRecord(currentRun) ? strField(currentRun, 'id') : null;
      if (currentId !== binding.runId) {
        return { status: 'blocked', error: err('run_mismatch', 'caller session is not bound to this Run') };
      }
    }
    return { status: 'ok', receipt: { role: 'coordinator', runId: binding.runId, runtimeId: status.verdict.receipt.runtimeId ?? null } };
  }

  // Worker scope comes from the current native Dispatch, not the supplied IDs
  // alone. Pi/OMP panes can have no reported session; native mutation gates
  // remain the origin authority, as for sessionless coordinators.
  const dispatchShow = await invokeOrca(
    binding,
    ['orchestration', 'dispatch-show', '--task', binding.taskId as string],
    noExtras,
  );
  if (dispatchShow.verdict.kind !== 'ok') {
    const fenced = probeFencedResult(dispatchShow.verdict);
    if (fenced !== null) return fenced;
    const code = dispatchShow.verdict.kind === 'blocked' ? dispatchShow.verdict.code : 'dispatch_unverified';
    return { status: 'blocked', error: err(code, `Dispatch context for task ${binding.taskId} could not be shown`) };
  }
  const dispatch = dispatchShow.verdict.result.dispatch;
  if (dispatch === null || dispatch === undefined) {
    return { status: 'fenced', error: err('dispatch_inactive', `Task ${binding.taskId} has no active Dispatch`) };
  }
  if (!isRecord(dispatch)) {
    return { status: 'unknown', error: err('receipt_incomplete', 'dispatch-show receipt carried a malformed dispatch') };
  }
  if (strField(dispatch, 'id') !== binding.dispatchId) {
    return { status: 'fenced', error: err('dispatch_superseded', 'the active Dispatch for this Task is a different attempt') };
  }
  if (strField(dispatch, 'run_id') !== binding.runId) {
    return { status: 'blocked', error: err('run_mismatch', 'Dispatch belongs to a different Run') };
  }
  const dStatus = strField(dispatch, 'status');
  if (dStatus !== 'pending' && dStatus !== 'dispatched') {
    return { status: 'fenced', error: err('dispatch_inactive', `Dispatch status is ${dStatus ?? 'unknown'}, not active`) };
  }
  if (dispatch.contract_version !== 1) {
    // dispatch_contexts.contract_version: 1 = current contract; 0 or any
    // other value is legacy/unrecognized — inspect-only, never owned.
    return { status: 'blocked', error: err('legacy_dispatch', 'Dispatch is not on the current orchestration contract; inspect-only') };
  }
  if (strField(dispatch, 'assignee_handle') !== binding.terminal) {
    return {
      status: 'blocked',
      error: err('terminal_mismatch', 'binding terminal does not match the Dispatch assignee'),
    };
  }
  const assigneeSession = strField(dispatch, 'assignee_orca_session_id');
  if (assigneeSession !== null && session === null) {
    return { status: 'blocked', error: err('caller_unverified', 'this Dispatch requires its reported caller session') };
  }
  if (assigneeSession !== null && assigneeSession !== session) {
    return { status: 'fenced', error: err('session_mismatch', 'caller session is not the Dispatch assignee') };
  }
  return {
    status: 'ok',
    receipt: { role: 'worker', runId: binding.runId, taskId: binding.taskId, dispatchId: binding.dispatchId, runtimeId: status.verdict.receipt.runtimeId ?? null },
  };
}

function toMailMessage(raw: Record<string, unknown>): MailMessage | null {
  const id = strField(raw, 'id');
  // A row without an explicit native type is unrepresentable: coercing it to
  // 'status' could let an unidentified question be processed()ed and acked,
  // so it fails the whole batch closed instead. Any present non-empty type
  // string passes through — there is no local type allowlist.
  const type = strField(raw, 'type');
  if (id === null || type === null) return null;
  const message: MailMessage = { id, type, payload: {} };
  let payload = raw.payload;
  if (typeof payload === 'string' && payload.length > 0) {
    try {
      payload = JSON.parse(payload);
    } catch {
      payload = { raw: payload };
    }
  }
  const payloadObj = isRecord(payload) ? payload : {};
  const taskId = strField(payloadObj, 'task_id') ?? strField(payloadObj, 'taskId') ?? strField(raw, 'task_id');
  const dispatchId = strField(payloadObj, 'dispatch_id') ?? strField(payloadObj, 'dispatchId') ?? strField(raw, 'dispatch_id');
  if (taskId !== null) message.taskId = taskId;
  if (dispatchId !== null) message.dispatchId = dispatchId;
  message.payload = {
    ...payloadObj,
    ...(strField(raw, 'subject') !== null ? { subject: strField(raw, 'subject') } : {}),
    ...(strField(raw, 'body') !== null ? { body: strField(raw, 'body') } : {}),
    ...(strField(raw, 'from_handle') !== null ? { from: strField(raw, 'from_handle') } : {}),
    ...(strField(raw, 'thread_id') !== null ? { threadId: strField(raw, 'thread_id') } : {}),
  };
  return message;
}

type ParsedBatch =
  | { kind: 'none' }
  | { kind: 'malformed' }
  | { kind: 'delivery'; delivery: MailDelivery; pointers: DeliveryMessagePointer[] };

/**
 * Durable state lives in stateDir/<actor key>/ where the key is a stable
 * hash of the binding's actor identity. Same actor restarted (fresh binding
 * JSON, same native IDs) keeps its pointers, pending question, fence and
 * journal; a different actor under the same stateDir can never touch them.
 */
function actorStateDir(root: string, binding: Binding): string {
  const key = createHash('sha256')
    .update(
      ['v1', binding.role, binding.runId, binding.terminal, binding.taskId ?? '', binding.dispatchId ?? ''].join('\u0000'),
    )
    .digest('hex')
    .slice(0, 24);
  return path.join(root, `actor-${key}`);
}

export class OrcaMailbox {
  private readonly binding: Binding;
  private readonly store: MailboxStore;
  private readonly signal?: AbortSignal;

  constructor(options: CoreOptions) {
    this.binding = validateBinding(options.binding);
    this.store = new MailboxStore(actorStateDir(options.stateDir, this.binding));
    this.signal = options.signal;
  }

  /** Durable pointer summary only — no bodies, specs, answers, or args. */
  status(): Record<string, unknown> {
    let state;
    let unresolved: JournalEntry[];
    try {
      state = this.store.readState();
      unresolved = this.store.unresolvedOps();
    } catch (e) {
      return {
        role: this.binding.role,
        runId: this.binding.runId,
        terminal: this.binding.terminal,
        storeError: e instanceof Error ? e.message : String(e),
      };
    }
    return {
      role: this.binding.role,
      runId: this.binding.runId,
      terminal: this.binding.terminal,
      taskId: this.binding.taskId ?? null,
      dispatchId: this.binding.dispatchId ?? null,
      fenced: state.fenced ?? null,
      pendingQuestion: state.pendingQuestion ?? null,
      delivery: state.delivery
        ? {
            deliveryId: state.delivery.deliveryId,
            messageCount: state.delivery.messages.length,
            unhandled: state.delivery.messages
              .filter((m) => !state.delivery!.handled.includes(m.id))
              .map((m) => ({ id: m.id, type: m.type })),
            receivedAt: state.delivery.receivedAt,
          }
        : null,
      unresolvedOps: unresolved.map((e) => ({ opId: e.opId, requestId: e.requestId, kind: e.kind, since: e.createdAt })),
    };
  }

  async ask(question: string, options?: string[], timeoutMs?: number): Promise<MailboxResult> {
    if (this.binding.role !== 'worker') {
      return { status: 'blocked', error: err('role_not_permitted', 'ask is worker-only; the coordinator answers via reply') };
    }
    if (typeof question !== 'string' || question.trim().length === 0) {
      return { status: 'blocked', error: err('invalid_argument', 'question must be a non-empty string') };
    }

    const timeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.floor(timeoutMs), NATIVE_WAIT_CAP_MS)
      : DEFAULT_ASK_TIMEOUT_MS;
    const args = ['orchestration', 'ask', '--question', question, '--from', this.binding.terminal, '--run', this.binding.runId, '--timeout-ms', String(timeout)];
    if (options && options.length > 0) {
      for (const o of options) {
        // Native accepts options as a CSV list; a comma inside one value
        // would silently split it, so it can never be admitted.
        if (typeof o !== 'string' || o.length === 0 || o.includes(',')) {
          return { status: 'blocked', error: err('invalid_argument', 'options must be non-empty strings without commas (native CSV list)') };
        }
      }
      args.push('--options', options.join(','));
    }
    return this.store.withLock(async () => {
      try {
        const state = this.store.readState();
        if (state.fenced) return fencedResult(state.fenced);
        const denied = await this.admission();
        if (denied) return denied;
        if (state.pendingQuestion) {
          return {
            status: 'blocked',
            error: err(
              'pending_question',
              `question ${state.pendingQuestion.messageId} is still awaiting an answer; resume it explicitly`,
            ),
          };
        }
        const unresolved = this.store.unresolvedOps();
        if (unresolved.length > 0) return unresolvedResult('ask', unresolved);
        return await this.mutateAsk(args, timeout + PROCESS_MARGIN_MS);
      } catch (e) {
        return storeFailure(e);
      }
    });
  }

  async resume(messageId?: string, timeoutMs?: number): Promise<MailboxResult> {
    if (this.binding.role !== 'worker') {
      return { status: 'blocked', error: err('role_not_permitted', 'resume is worker-only') };
    }
    if (messageId !== undefined && (typeof messageId !== 'string' || messageId.trim().length === 0)) {
      return { status: 'blocked', error: err('invalid_argument', 'messageId must be a non-empty string') };
    }
    const timeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.floor(timeoutMs), NATIVE_WAIT_CAP_MS)
      : DEFAULT_ASK_TIMEOUT_MS;
    return this.store.withLock(async () => {
      try {
        let state = this.store.readState();
        if (state.fenced) return fencedResult(state.fenced);
        const denied = await this.admission();
        if (denied) return denied;
        const pending = state.pendingQuestion?.messageId;
        if (messageId !== undefined && pending !== undefined && messageId !== pending) {
          return {
            status: 'blocked',
            error: err('pending_question_mismatch', `durable pending question is ${pending}, not ${messageId}`),
          };
        }
        // resume is a recovery path ONLY for prior question ops: each one is
        // reconciled through request-show before the resume runs. Unrelated
        // unresolved ops (reply/check/ack or an unprobeable question) block it.
        for (const entry of this.store.unresolvedOps()) {
          if (entry.kind !== 'ask' && entry.kind !== 'resume') {
            return unresolvedResult('resume', [entry]);
          }
          if (!entry.requestId) {
            return {
              status: 'blocked',
              error: err(
                'unresolved_mutation',
                `unproven ${entry.kind} ${entry.opId} has no native request ID; run recover()`,
              ),
            };
          }
          const probe = await this.probeRequest(entry.requestId);
          if (probe === null || probe.state !== 'completed') {
            return {
              status: 'blocked',
              error: err(
                'unresolved_mutation',
                `prior ${entry.kind} is still unproven (request ${entry.requestId}); run recover()`,
              ),
            };
          }
          this.applyCompletedRecovery(entry, probe.receipt);
        }
        state = this.store.readState();
        const target = messageId ?? state.pendingQuestion?.messageId;
        if (target === undefined) {
          return { status: 'blocked', error: err('invalid_argument', 'no messageId given and no durable pending question to resume') };
        }
        if (state.pendingQuestion && state.pendingQuestion.messageId !== target) {
          return {
            status: 'blocked',
            error: err('pending_question_mismatch', `durable pending question is ${state.pendingQuestion.messageId}, not ${target}`),
          };
        }
        const args = ['orchestration', 'ask', '--resume', target, '--from', this.binding.terminal, '--run', this.binding.runId, '--timeout-ms', String(timeout)];
        return await this.mutateAsk(args, timeout + PROCESS_MARGIN_MS, 'resume', target);
      } catch (e) {
        return storeFailure(e);
      }
    });
  }

  async receive(waitMs?: number): Promise<MailboxResult> {
    const args = ['orchestration', 'check', '--terminal', this.binding.terminal];
    if (this.binding.role === 'coordinator') args.push('--run', this.binding.runId);
    const wait = typeof waitMs === 'number' && Number.isFinite(waitMs) && waitMs > 0 ? Math.min(Math.floor(waitMs), NATIVE_WAIT_CAP_MS) : 0;
    if (wait > 0) args.push('--wait', '--timeout-ms', String(wait));
    return this.store.withLock(async () => {
      try {
        const state = this.store.readState();
        if (state.fenced) return fencedResult(state.fenced);
        const denied = await this.admission();
        if (denied) return denied;
        // A plain check only observes/replays the native FIFO. Keep this
        // reconciliation channel available even when a mutation is unknown;
        // it never grants permission to retry that mutation or acknowledge it.
        return await this.mutateCheck(args, Math.max(wait + PROCESS_MARGIN_MS, 30_000));
      } catch (e) {
        return storeFailure(e);
      }
    });
  }

  async reply(messageId: string, answer: string): Promise<MailboxResult> {
    if (typeof messageId !== 'string' || messageId.trim().length === 0) {
      return { status: 'blocked', error: err('invalid_argument', 'messageId must be a non-empty native ID') };
    }
    if (typeof answer !== 'string' || answer.length === 0) {
      return { status: 'blocked', error: err('invalid_argument', 'answer must be a non-empty string') };
    }
    const args = [
      'orchestration', 'reply',
      '--id', messageId,
      '--body', answer,
      '--from', this.binding.terminal,
      '--run', this.binding.runId,
    ];
    return this.store.withLock(async () => {
      try {
        const state = this.store.readState();
        if (state.fenced) return fencedResult(state.fenced);
        const denied = await this.admission();
        if (denied) return denied;
        const unresolved = this.store.unresolvedOps();
        if (unresolved.length > 0) return unresolvedResult('reply', unresolved);
        return await this.mutateReply(messageId, args);
      } catch (e) {
        return storeFailure(e);
      }
    });
  }

  async processed(messageId: string, evidencePath: string): Promise<MailboxResult> {
    if (typeof messageId !== 'string' || messageId.trim().length === 0) {
      return { status: 'blocked', error: err('invalid_argument', 'messageId must be a non-empty native ID') };
    }
    if (typeof evidencePath !== 'string' || evidencePath.trim().length === 0) {
      return { status: 'blocked', error: err('invalid_argument', 'evidencePath must be a non-empty path') };
    }
    const resolved = path.isAbsolute(evidencePath) ? evidencePath : path.resolve(this.binding.cwd, evidencePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return { status: 'blocked', error: err('evidence_missing', `evidence file does not exist: ${resolved}`) };
    }
    if (!stat.isFile()) {
      return { status: 'blocked', error: err('evidence_missing', `evidence path is not a file: ${resolved}`) };
    }
    return this.store.withLock(async () => {
      try {
        const state = this.store.readState();
        if (state.fenced) return fencedResult(state.fenced);
        const denied = await this.admission();
        if (denied) return denied;
        const unresolved = this.store.unresolvedOps();
        if (unresolved.length > 0) return unresolvedResult('processed', unresolved);
        const delivery = state.delivery;
        if (!delivery || !delivery.messages.some((m) => m.id === messageId)) {
          return { status: 'blocked', error: err('message_not_delivered', `message ${messageId} is not part of the current unacknowledged delivery`) };
        }
        const pointer = delivery.messages.find((m) => m.id === messageId);
        if (pointer && pointer.type === 'question') {
          return { status: 'blocked', error: err('question_requires_reply', `question ${messageId} is handled only by a successful reply`) };
        }
        if (delivery.handled.includes(messageId)) {
          return { status: 'ok', messageId, receipt: { recorded: 'already_handled' } };
        }
        delivery.handled.push(messageId);
        this.store.writeState(state);
        return { status: 'ok', messageId, receipt: { recorded: 'processed', evidencePath: resolved } };
      } catch (e) {
        return storeFailure(e);
      }
    });
  }

  async ack(deliveryId?: string): Promise<MailboxResult> {
    if (deliveryId !== undefined && (typeof deliveryId !== 'string' || deliveryId.trim().length === 0)) {
      return { status: 'blocked', error: err('invalid_argument', 'deliveryId must be a non-empty string') };
    }
    return this.store.withLock(async () => {
      try {
        const state = this.store.readState();
        if (state.fenced) return fencedResult(state.fenced);
        const denied = await this.admission();
        if (denied) return denied;
        const current = state.delivery;
        if (!current) {
          return {
            status: 'blocked',
            error: err(
              'delivery_untracked',
              'no tracked current delivery to acknowledge; receive() replays the outstanding native batch first',
            ),
          };
        }
        if (deliveryId !== undefined && deliveryId !== current.deliveryId) {
          return {
            status: 'blocked',
            error: err('delivery_mismatch', `tracked delivery is ${current.deliveryId}, not ${deliveryId}`),
          };
        }
        const id = current.deliveryId;
        // Replay-safe ops and a prior ack intent for THIS same batch may not
        // block: the fresh ack attempt is the only way that intent resolves.
        const blocking = this.store
          .unresolvedOps()
          .filter((e) => e.kind !== 'check' && !(e.kind === 'ack' && e.deliveryId === id));
        if (blocking.length > 0) return unresolvedResult('ack', blocking);
        const unhandled = current.messages.filter((m) => !current.handled.includes(m.id));
        if (unhandled.length > 0) {
          return {
            status: 'blocked',
            error: err(
              'unhandled_messages',
              `delivery ${id} has unhandled messages: ${unhandled.map((m) => `${m.id}(${m.type})`).join(', ')}`,
            ),
          };
        }
        const args = ['orchestration', 'check', '--terminal', this.binding.terminal, '--ack', id];
        if (this.binding.role === 'coordinator') args.push('--run', this.binding.runId);
        return await this.mutateCheck(args, 90_000, 'ack', id);
      } catch (e) {
        return storeFailure(e);
      }
    });
  }

  async recover(): Promise<MailboxResult> {
    return this.store.withLock(async () => {
      try {
        let state;
        try {
          state = this.store.readState();
        } catch (e) {
          return { status: 'unknown', error: err('state_corrupt', e instanceof Error ? e.message : String(e)) };
        }
        if (state.fenced) {
          return { status: 'fenced', error: err('consumer_fenced', 'binding is fenced; recovery cannot restore old authority'), receipt: { fenced: state.fenced } };
        }
        const denied = await this.admission();
        if (denied) return denied;
        const probed: unknown[] = [];
        const unprobeable: unknown[] = [];
        const summary: Record<string, unknown> = { probed, unprobeable };
        const unresolved = this.store.unresolvedOps();
        let needFreshCheck = false;
        for (const entry of unresolved) {
          if (entry.kind === 'check') {
            // A lost consuming check is reconciled by replay below; it never
            // needs a request-show probe and can never wedge the mailbox.
            continue;
          }
          if (entry.kind === 'ack') {
            // Ack consumption is proven only by a fresh check showing the
            // recorded delivery gone or superseded — request-show is not the
            // ledger for consumption.
            needFreshCheck = true;
            continue;
          }
          if (typeof entry.requestId !== 'string' || entry.requestId.length === 0) {
            unprobeable.push({ opId: entry.opId, kind: entry.kind, reason: 'no native request ID observed' });
            continue;
          }
          const probe = await this.probeRequest(entry.requestId);
          if (probe === null) {
            unprobeable.push({ opId: entry.opId, requestId: entry.requestId, probe: 'unreachable' });
            continue;
          }
          probed.push({ opId: entry.opId, requestId: entry.requestId, requestState: probe.state });
          if (probe.state === 'completed') {
            this.applyCompletedRecovery(entry, probe.receipt);
          }
          // 'absent', 'pending' or anything else: NOT proof of non-effect.
          // The op stays unresolved and keeps blocking admission.
        }
        if (needFreshCheck) {
          const args = ['orchestration', 'check', '--terminal', this.binding.terminal];
          if (this.binding.role === 'coordinator') args.push('--run', this.binding.runId);
          const fresh = await this.mutateCheck(args, 30_000, 'check');
          summary.freshCheck = fresh.status;
        }
        // Any remaining unresolved check op was superseded by replay; close
        // it as unproven rather than wedging the receive path.
        for (const entry of this.store.unresolvedOps()) {
          if (entry.kind === 'check') {
            this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'unknown' });
          }
        }
        const stillUnresolved = this.store.unresolvedOps();
        const fresh = this.store.readState();
        if (fresh.pendingQuestion) summary.pendingQuestion = fresh.pendingQuestion.messageId;
        if (stillUnresolved.length > 0) {
          const withoutId = stillUnresolved.filter((e) => !e.requestId).length;
          return {
            status: 'unknown',
            error: err(
              'recovery_incomplete',
              `${stillUnresolved.length} mutation(s) still unproven` +
                (withoutId > 0 ? ` (${withoutId} have no native request ID and can never be probed; manual reconciliation required)` : '; rerun recover later'),
            ),
            receipt: summary,
          };
        }
        return { status: 'ok', receipt: summary };
      } catch (e) {
        return storeFailure(e);
      }
    });
  }

  // ---------- internals ----------

  /** Verify fresh attempt authority before effects; transport failures stay unknown. */
  private async admission(): Promise<MailboxResult | null> {
    let verdict: MailboxResult;
    try {
      verdict = await verifyBinding(this.binding, this.signal);
    } catch {
      return { status: 'unknown', error: err('runtime_unreachable', 'native binding verification failed') };
    }
    if (verdict.status === 'ok') return null;
    if (verdict.status === 'fenced') {
      const state = this.store.readState();
      if (!state.fenced) {
        state.fenced = { code: verdict.error?.code ?? 'consumer_fenced', since: new Date().toISOString() };
        this.store.writeState(state);
      }
    }
    return verdict;
  }

  /** request-show probe. Null = unreachable/unusable receipt. */
  private async probeRequest(requestId: string): Promise<{ state: string; receipt: unknown } | null> {
    const probe = await invokeOrca(
      this.binding,
      ['orchestration', 'request-show', '--request', requestId],
      { cwd: this.binding.cwd, timeoutMs: 30_000, extraArgs: readExtras(this.binding), signal: this.signal },
    );
    if (probe.verdict.kind !== 'ok') return null;
    return { state: strField(probe.verdict.result, 'state') ?? 'malformed', receipt: probe.verdict.result.receipt };
  }

  private fenced(verdict: Extract<TransportVerdict, { kind: 'fenced' }>): MailboxResult {
    const state = this.store.readState();
    state.fenced = { code: verdict.code, since: new Date().toISOString() };
    this.store.writeState(state);
    return { status: 'fenced', error: err(verdict.code, verdict.message) };
  }

  private async journal(op: OpKind, refs?: { messageId?: string; deliveryId?: string }): Promise<JournalEntry> {
    const entry: JournalEntry = {
      opId: `op_${randomUUID()}`,
      kind: op,
      state: 'unresolved',
      ...(refs?.messageId !== undefined ? { messageId: refs.messageId } : {}),
      ...(refs?.deliveryId !== undefined ? { deliveryId: refs.deliveryId } : {}),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.store.appendJournal(entry);
    return entry;
  }

  /**
   * Apply a proven `completed` request-show receipt to one unresolved entry.
   * Validation is per-operation: a malformed or empty receipt proves nothing
   * and NEVER clears the unresolved entry.
   */
  private applyCompletedRecovery(entry: JournalEntry, receipt: unknown): void {
    const r = isRecord(receipt) ? receipt : null;
    switch (entry.kind) {
      case 'ask':
      case 'resume': {
        const messageId = r ? strField(r, 'messageId') : null;
        if (r === null || messageId === null) return;
        const answered = r.answer !== null && r.answer !== undefined;
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: answered ? 'answered' : 'pending', messageId });
        const state = this.store.readState();
        if (answered) {
          if (state.pendingQuestion?.messageId === messageId) {
            delete state.pendingQuestion;
            this.store.writeState(state);
          }
        } else if (!state.pendingQuestion) {
          // Completed without an answer: the question is still open natively.
          state.pendingQuestion = { messageId, since: new Date().toISOString() };
          this.store.writeState(state);
        }
        // A proven resume reconciles only prior question ops already tied to
        // this exact message ID — never unrelated unknowns.
        if (entry.kind === 'resume') this.resolveMatchingQuestionOps(messageId, entry.opId);
        return;
      }
      case 'reply': {
        if (r === null) return;
        const target = strField(r, 'question') ?? strField(r, 'questionId') ?? strField(r, 'messageId');
        if (target === null || (entry.messageId !== undefined && target !== entry.messageId)) return;
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'ok', messageId: entry.messageId ?? target });
        this.markHandled(target);
        return;
      }
    }
  }

  /** Resolve prior question ops proven to be the same native question. */
  private resolveMatchingQuestionOps(messageId: string, exceptOpId: string): void {
    for (const e of this.store.unresolvedOps()) {
      if (e.opId === exceptOpId) continue;
      if ((e.kind === 'ask' || e.kind === 'resume') && e.messageId === messageId) {
        this.store.updateJournal(e.opId, { state: 'resolved', outcome: 'unknown' });
      }
    }
  }

  /** Mark a delivered message handled once a native reply is proven. */
  private markHandled(messageId: string): void {
    const state = this.store.readState();
    if (
      state.delivery &&
      state.delivery.messages.some((m) => m.id === messageId) &&
      !state.delivery.handled.includes(messageId)
    ) {
      state.delivery.handled.push(messageId);
      this.store.writeState(state);
    }
  }

  /**
   * A completed non-timeout check proves the outstanding native batch:
   *  - no delivery observed ⇒ any tracked batch was consumed natively,
   *  - an unresolved ack intent whose recorded delivery is no longer the
   *    observed batch is proven consumed (the SAME batch observed again
   *    stays unresolved — the ack outcome is still unknown),
   *  - older unresolved check ops are superseded by this observation.
   */
  private reconcileAfterCheck(observed: string | null, exceptOpId: string): void {
    const state = this.store.readState();
    if (observed === null && state.delivery) {
      delete state.delivery;
      this.store.writeState(state);
    }
    for (const e of this.store.unresolvedOps()) {
      if (e.opId === exceptOpId) continue;
      if (e.kind === 'check') {
        this.store.updateJournal(e.opId, { state: 'resolved', outcome: 'unknown' });
      } else if (e.kind === 'ack' && e.deliveryId !== undefined && e.deliveryId !== observed) {
        this.store.updateJournal(e.opId, { state: 'resolved', outcome: 'ok' });
        const s = this.store.readState();
        if (s.delivery?.deliveryId === e.deliveryId) {
          delete s.delivery;
          this.store.writeState(s);
        }
      }
    }
  }


  /**
   * Faithful whole-batch validation. An absent `messages` field is never a
   * proof of emptiness: only an actual array counts, `count` (when natively
   * reported) must equal the batch length, every message must be
   * representable, and an observed-empty batch must carry the explicit
   * `deliveryId: null` identity — `deliveryId` must otherwise be a usable
   * non-empty string. Anything else is malformed: nothing is filtered,
   * recorded, or acknowledged.
   */
  private parseDelivery(r: Record<string, unknown>): ParsedBatch {
    const messagesRaw = r.messages;
    const count = r.count;
    if (count !== undefined && (typeof count !== 'number' || !Number.isInteger(count) || count < 0)) {
      return { kind: 'malformed' };
    }
    if (!Array.isArray(messagesRaw)) {
      return { kind: 'malformed' };
    }
    if (count !== undefined && count !== messagesRaw.length) {
      return { kind: 'malformed' };
    }
    const messages: MailMessage[] = [];
    const pointers: DeliveryMessagePointer[] = [];
    for (const raw of messagesRaw) {
      if (!isRecord(raw)) return { kind: 'malformed' };
      const message = toMailMessage(raw);
      if (message === null) return { kind: 'malformed' };
      messages.push(message);
      pointers.push({
        id: message.id,
        type: message.type,
        ...(message.taskId !== undefined ? { taskId: message.taskId } : {}),
        ...(message.dispatchId !== undefined ? { dispatchId: message.dispatchId } : {}),
      });
    }
    if (messages.length === 0) {
      // The native empty-batch shape is `deliveryId: null`; an empty batch
      // claiming a non-empty delivery identity is not a faithful view.
      return r.deliveryId === null ? { kind: 'none' } : { kind: 'malformed' };
    }
    const deliveryId = r.deliveryId;
    if (typeof deliveryId !== 'string' || deliveryId.length === 0) {
      return { kind: 'malformed' };
    }
    return { kind: 'delivery', delivery: { id: deliveryId, messages }, pointers };
  }

  private recordDelivery(parsed: { delivery: MailDelivery; pointers: DeliveryMessagePointer[] }): MailDelivery {
    const state = this.store.readState();
    const existing = state.delivery;
    const handled =
      existing && existing.deliveryId === parsed.delivery.id
        ? existing.handled.filter((id) => parsed.pointers.some((p) => p.id === id))
        : [];
    state.delivery = {
      deliveryId: parsed.delivery.id,
      messages: parsed.pointers,
      handled,
      receivedAt: existing && existing.deliveryId === parsed.delivery.id ? existing.receivedAt : new Date().toISOString(),
    };
    this.store.writeState(state);
    return parsed.delivery;
  }

  private async mutateAsk(args: string[], processMs: number, kind: 'ask' | 'resume' = 'ask', resumeId?: string): Promise<MailboxResult> {
    const entry = await this.journal(kind, resumeId === undefined ? {} : { messageId: resumeId });
    const { verdict } = await invokeOrca(this.binding, args, {
      cwd: this.binding.cwd,
      timeoutMs: processMs,
      signal: this.signal,
    });
    this.harvestRequestId(entry, verdict);
    switch (verdict.kind) {
      case 'ok': {
        const r = verdict.result;
        const messageId = strField(r, 'messageId') ?? resumeId ?? null;
        const answer = r.answer;
        const answered = answer !== null && answer !== undefined;
        if (answered && messageId) {
          this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'answered', messageId });
          const state = this.store.readState();
          if (state.pendingQuestion?.messageId === messageId) delete state.pendingQuestion;
          this.store.writeState(state);
          if (kind === 'resume') this.resolveMatchingQuestionOps(messageId, entry.opId);
          return { status: 'answered', messageId, answer, receipt: this.pointerReceipt(verdict) };
        }
        if (r.timedOut === true && messageId) {
          this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'pending', messageId });
          const state = this.store.readState();
          state.pendingQuestion = { messageId, since: new Date().toISOString() };
          this.store.writeState(state);
          if (kind === 'resume') this.resolveMatchingQuestionOps(messageId, entry.opId);
          return { status: 'pending', messageId, receipt: this.pointerReceipt(verdict) };
        }
        if (messageId && (r.cancelled === true || r.connectionLost === true)) {
          // The question exists natively; only the wait ended.
          this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'pending', messageId });
          const state = this.store.readState();
          state.pendingQuestion = { messageId, since: new Date().toISOString() };
          this.store.writeState(state);
          if (kind === 'resume') this.resolveMatchingQuestionOps(messageId, entry.opId);
          return { status: 'pending', messageId, receipt: this.pointerReceipt(verdict) };
        }
        // ok receipt with no messageId/answer is an unexpected shape: the
        // enqueue is unproven, so the entry stays unresolved and gated.
        this.store.updateJournal(entry.opId, { outcome: 'unknown' });
        return { status: 'unknown', error: err('receipt_incomplete', 'ask receipt carried no messageId or answer') };
      }
      case 'fenced': {
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'fenced' });
        return this.fenced(verdict);
      }
      case 'blocked': {
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'blocked' });
        return { status: 'blocked', error: err(verdict.code, verdict.message), receipt: this.pointerReceipt(verdict) };
      }
      case 'unknown':
      default: {
        // Lost response: if a receipt ever carried a native requestId it is
        // journaled; recover() can only probe proven native identity. Never
        // treat this as approval, and never retry the question.
        return { status: 'unknown', error: err(verdict.code, verdict.message) };
      }
    }
  }

  private async mutateCheck(args: string[], processMs: number, kind: 'check' | 'ack' = 'check', ackedId?: string): Promise<MailboxResult> {
    const entry = await this.journal(kind, ackedId !== undefined ? { deliveryId: ackedId } : undefined);
    const { verdict } = await invokeOrca(this.binding, args, {
      cwd: this.binding.cwd,
      timeoutMs: processMs,
      extraArgs: readExtras(this.binding),
      signal: this.signal,
    });
    this.harvestRequestId(entry, verdict);
    switch (verdict.kind) {
      case 'ok': {
        const r = verdict.result;
        const parsed = this.parseDelivery(r);
        if (parsed.kind === 'malformed') {
          // Fail closed: the batch is never filtered into a partial view and
          // never acknowledged. A plain check resolves — the command ran and
          // the untouched native replay remains the safe reconciliation path.
          // An ack receipt that cannot prove consumption leaves the intent
          // UNRESOLVED (not resolved-unknown): resolving it would admit a
          // blind ack retry that could consume whatever batch sits at the
          // head by then. Only recover()'s fresh-check proof closes it.
          if (kind === 'check') {
            this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'unknown' });
          }
          return {
            status: 'unknown',
            error: err('malformed_batch', 'check receipt could not be represented faithfully; nothing recorded or acknowledged'),
            receipt: this.pointerReceipt(verdict),
          };
        }
        const timedOut = r.timedOut === true;
        const observed = parsed.kind === 'delivery' ? parsed.delivery.id : null;
        if (parsed.kind === 'delivery') this.recordDelivery(parsed);
        if (!timedOut) this.reconcileAfterCheck(observed, entry.opId);
        if (kind === 'ack') {
          // Consumption is proven only by an exact acknowledged ID, a
          // faithful different batch, or a non-timeout explicit-empty
          // receipt; a positive acknowledged field stays valid even when
          // the receipt also reports timedOut. Same-batch replay or a
          // timeout without independent consumption proof stays unresolved.
          const acknowledged = strField(r, 'acknowledged');
          const consumed = ackedId !== undefined && observed !== ackedId
            && (acknowledged === ackedId || parsed.kind === 'delivery' || !timedOut);
          if (!consumed) {
            return {
              status: 'unknown',
              error: err('ack_unproven', 'ack receipt did not prove consumption of the attempted delivery; the intent stays unresolved'),
              receipt: this.pointerReceipt(verdict),
            };
          }
          const state = this.store.readState();
          if (ackedId !== undefined && state.delivery?.deliveryId === ackedId) {
            delete state.delivery;
            this.store.writeState(state);
          }
          this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'ok' });
          return parsed.kind === 'delivery' && parsed.delivery.messages.length > 0
            ? { status: 'ok', delivery: parsed.delivery, receipt: this.pointerReceipt(verdict) }
            : { status: 'ok', receipt: this.pointerReceipt(verdict) };
        }
        this.store.updateJournal(entry.opId, {
          state: 'resolved',
          outcome: timedOut ? 'pending' : 'ok',
          ...(parsed.kind === 'delivery' ? { deliveryId: parsed.delivery.id } : {}),
        });
        if (parsed.kind === 'delivery' && parsed.delivery.messages.length > 0) {
          return { status: 'ok', delivery: parsed.delivery, receipt: this.pointerReceipt(verdict) };
        }
        return { status: 'pending', receipt: this.pointerReceipt(verdict) };
      }
      case 'fenced': {
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'fenced' });
        return this.fenced(verdict);
      }
      case 'blocked': {
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'blocked' });
        return { status: 'blocked', error: err(verdict.code, verdict.message), receipt: this.pointerReceipt(verdict) };
      }
      case 'unknown':
      default: {
        return { status: 'unknown', error: err(verdict.code, verdict.message) };
      }
    }
  }

  private async mutateReply(messageId: string, args: string[]): Promise<MailboxResult> {
    const entry = await this.journal('reply', { messageId });
    const { verdict } = await invokeOrca(this.binding, args, {
      cwd: this.binding.cwd,
      timeoutMs: 60_000,
      // native reply accepts neither --to nor --dispatch-capability
      extraArgs: withoutFlags(this.binding.extraArgs, { '--to': true, '--dispatch-capability': true }),
      signal: this.signal,
    });
    this.harvestRequestId(entry, verdict);
    switch (verdict.kind) {
      case 'ok': {
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'ok', messageId });
        this.markHandled(messageId);
        return { status: 'ok', messageId, receipt: this.pointerReceipt(verdict) };
      }
      case 'fenced': {
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'fenced' });
        return this.fenced(verdict);
      }
      case 'blocked': {
        this.store.updateJournal(entry.opId, { state: 'resolved', outcome: 'blocked' });
        return { status: 'blocked', error: err(verdict.code, verdict.message), receipt: this.pointerReceipt(verdict) };
      }
      case 'unknown':
      default: {
        return { status: 'unknown', error: err(verdict.code, verdict.message) };
      }
    }
  }

  /**
   * Copy a native mutation request ID from an observed receipt into the
   * journal. Sources: result.mutation.requestId and the request id Orca
   * embeds in error data (error.data.orchestrationRequestId). Top-level
   * receipt `id` is a per-command UUID and is NEVER treated as a request ID.
   */
  private harvestRequestId(entry: JournalEntry, verdict: TransportVerdict): void {
    if (!('receipt' in verdict) || !verdict.receipt) return;
    const receipt = verdict.receipt;
    let requestId: string | null = null;
    const mutation = isRecord(receipt.result?.mutation) ? receipt.result.mutation : null;
    if (mutation && typeof mutation.requestId === 'string') {
      requestId = mutation.requestId;
    } else {
      const data = isRecord(receipt.error?.data) ? receipt.error.data : null;
      if (data && typeof data.orchestrationRequestId === 'string') {
        requestId = data.orchestrationRequestId;
      }
    }
    if (requestId !== null && entry.requestId !== requestId) {
      this.store.updateJournal(entry.opId, { requestId });
      entry.requestId = requestId;
    }
  }

  /** Receipt with pointer fields only — never result bodies or payloads. */
  private pointerReceipt(verdict: { kind: string; receipt?: unknown }): Record<string, unknown> {
    const receipt = isRecord(verdict.receipt) ? verdict.receipt : null;
    const result = isRecord(receipt?.result) ? receipt.result : null;
    const out: Record<string, unknown> = {};
    const meta = isRecord(receipt?._meta) ? receipt._meta : null;
    if (meta && 'runtimeId' in meta) out.runtimeId = meta.runtimeId;
    if (result) {
      const mutation = isRecord(result.mutation) ? result.mutation : null;
      if (mutation && typeof mutation.requestId === 'string') out.requestId = mutation.requestId;
      if (typeof result.messageId === 'string') out.messageId = result.messageId;
      if (typeof result.deliveryId === 'string') out.deliveryId = result.deliveryId;
      if (typeof result.timedOut === 'boolean') out.timedOut = result.timedOut;
      if (typeof result.replayed === 'boolean') out.replayed = result.replayed;
      if (typeof result.acknowledged === 'string') out.acknowledged = result.acknowledged;
    }
    return out;
  }
}
