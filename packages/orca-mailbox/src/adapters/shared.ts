// Shared Pi/OMP extension adapter for the Orca mailbox package.
// Both harnesses expose a compatible extension factory (pi.on / pi.registerTool /
// pi.registerFlag / pi.getFlag) and both accept plain JSON-schema objects as tool
// `parameters` (verified against the installed CLIs). The runtime
// differences are confined to the AdapterHooks contract below: event names, and
// per-tool extras (OMP `approval`, Pi `annotations`/`namespace`).
//
// This module is deliberately thin: every mailbox decision goes through
// ../core.js and every dependency check through ../preflight.js. The adapter only
// resolves session identity, loads the durable per-session binding pointer,
// enforces role restrictions, and injects ephemeral pending reminders into the
// model context after real lifecycle boundaries. It never accepts, answers,
// acknowledges, heartbeats, queues, or consumes a Delivery on its own.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { ENV_STATE, OrcaMailbox, resolveMailboxStateRoot, validateBinding, verifyBinding } from '../core.js';
import { preflight, EXPECTED_ADAPTER_TOOLS } from '../preflight.js';
import type { Binding, MailboxResult, PreflightOptions, RuntimeKind } from '../types.js';

/** CLI flags both runtimes register (launch: --orca-mailbox-context /abs/binding.json). */
export const FLAG_CONTEXT = 'orca-mailbox-context';
export const FLAG_STATE = 'orca-mailbox-state';
/** Environment fallbacks when the flags are absent. */
export const ENV_CONTEXT = 'INTEC_ORCA_MAILBOX_CONTEXT';
/** customType of the ephemeral context pointer; filtered and re-injected, never persisted. */
export const POINTER_CUSTOM_TYPE = 'orca-mailbox-pointer';
const SESSIONS_DIR = 'sessions';

const DEFAULT_STATE_DIR = resolveMailboxStateRoot();
const POINTER_VERSION = 1;
/** Lowercase stopReason fragments that count as a failed turn. */
const FAILED_STOP_WORDS = ['error', 'abort', 'cancel'];

/** Minimal structural surface the adapter needs from either ExtensionAPI. */
export interface ExtensionApiLike {
  on(event: string, handler: (event: never, ctx: AdapterContext) => unknown): unknown;
  registerTool(tool: Record<string, unknown> & { name: string }): void;
  registerFlag?(name: string, options: { description?: string; type: 'string' | 'boolean'; default?: string | boolean }): void;
  getFlag?(name: string): unknown;
  getActiveTools?(): string[];
}

export interface AdapterContext {
  cwd?: string;
  mode?: string;
  sessionManager?: {
    getSessionId?: () => unknown;
    getSessionFile?: () => unknown;
  };
  ui?: {
    setStatus?: (key: string, text?: string) => unknown;
  };
  signal?: AbortSignal;
}

export type MailboxToolId = (typeof EXPECTED_ADAPTER_TOOLS)[number];


/**
 * Per-runtime wiring. Both runtimes get plain JSON-schema parameters; hooks only
 * carry the event names that genuinely exist and the per-tool extras each
 * runtime supports (OMP `approval`, Pi `annotations`/`namespace`).
 */
export interface AdapterHooks {
  runtime: RuntimeKind;
  /** Events after which session identity and binding must be re-read and the entry reminder re-armed. */
  sessionBoundary: string[];
  /** Events meaning the model context was compacted; arm the recovery reminder. */
  compaction: string[];
  /** Runtime-specific fields merged into each registered tool definition. */
  toolExtra?: (tool: MailboxToolId) => Record<string, unknown>;
}

type Role = Binding['role'] | 'any';

interface ToolSpec {
  label: string;
  description: string;
  /** Which binding role may call the tool; enforced in the adapter and in core. */
  role: Role;
  /** Local pointer reads only; skips the reconcile probe before running. */
  localReadOnly?: boolean;
  /** Native mailbox ops only; bind and preflight are handled explicitly. */
  run?: (mailbox: OrcaMailbox, params: Record<string, unknown>) => Promise<MailboxResult>;
  parameters: Record<string, unknown>;
}

function obj(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}

const TOOLS: Record<MailboxToolId, ToolSpec> = {
  orca_mailbox_bind: {
    label: 'Orca Mailbox Bind',
    description: 'Bind this session to a verified Orca mailbox context (absolute binding JSON path). The binding is verified against the live Run and persisted per session; later effects verify current authority, while status reads local pointers only. Never invent IDs.',
    role: 'any',
    parameters: obj({ context: { type: 'string', description: 'Absolute path to the binding JSON file' } }, ['context']),
  },
  orca_mailbox_ask: {
    label: 'Orca Mailbox Ask',
    description: 'Worker only: ask the coordinator a blocking question through the native Orca mailbox. A timeout leaves a durable pending question, never an approval; resume it with orca_mailbox_resume.',
    role: 'worker',
    run: (m, p) => m.ask(stringParam(p, 'question', true), stringArrayParam(p, 'options'), numberParam(p, 'timeoutMs')),
    parameters: obj(
      {
        question: { type: 'string', description: 'Question text for the coordinator' },
        options: { type: 'array', items: { type: 'string' }, description: 'Optional answer choices' },
        timeoutMs: { type: 'number', description: 'Optional wait bound in milliseconds before the question is left durable' },
      },
      ['question'],
    ),
  },
  orca_mailbox_resume: {
    label: 'Orca Mailbox Resume',
    description: 'Worker only: resume a durable pending question by its native message ID (or the recorded pending one). An unknown result stays unknown, never an answer.',
    role: 'worker',
    run: (m, p) => m.resume(stringParam(p, 'messageId'), numberParam(p, 'timeoutMs')),
    parameters: obj({
      messageId: { type: 'string', description: 'Native message ID of the pending question; omitted uses the recorded pointer' },
      timeoutMs: { type: 'number', description: 'Optional wait bound in milliseconds' },
    }),
  },
  orca_mailbox_receive: {
    label: 'Orca Mailbox Receive',
    description: 'Check the bound Run mailbox for the oldest unacknowledged FIFO Delivery (whole batch, replayed until acked). Handle every message, then orca_mailbox_ack only after all are done.',
    role: 'any',
    run: (m, p) => m.receive(numberParam(p, 'waitMs')),
    parameters: obj({ waitMs: { type: 'number', description: 'Optional wait bound in milliseconds for a delivery to arrive' } }),
  },
  orca_mailbox_reply: {
    label: 'Orca Mailbox Reply',
    description: 'Reply to a question message by its native message ID. Only a successful native reply settles the question.',
    role: 'any',
    run: (m, p) => m.reply(stringParam(p, 'messageId', true), stringParam(p, 'answer', true)),
    parameters: obj(
      { messageId: { type: 'string', description: 'Native message ID of the question' }, answer: { type: 'string', description: 'Answer body' } },
      ['messageId', 'answer'],
    ),
  },
  orca_mailbox_processed: {
    label: 'Orca Mailbox Processed',
    description: 'Mark a non-question message handled by pointing at existing evidence written by the external handler. Never manufactures acceptance.',
    role: 'any',
    run: (m, p) => m.processed(stringParam(p, 'messageId', true), stringParam(p, 'evidencePath', true)),
    parameters: obj(
      {
        messageId: { type: 'string', description: 'Native message ID of the handled message' },
        evidencePath: { type: 'string', description: 'Existing evidence file, absolute or relative to binding.cwd' },
      },
      ['messageId', 'evidencePath'],
    ),
  },
  orca_mailbox_ack: {
    label: 'Orca Mailbox Ack',
    description: 'Acknowledge the current whole Delivery batch so Orca stops replaying it. Call only after every message in the batch is answered or processed.',
    role: 'any',
    run: (m, p) => m.ack(stringParam(p, 'deliveryId')),
    parameters: obj({ deliveryId: { type: 'string', description: 'Delivery ID to acknowledge; omitted acknowledges the recorded batch' } }),
  },
  orca_mailbox_recover: {
    label: 'Orca Mailbox Recover',
    description: 'Bounded reconciliation of the local journal with native mailbox state after restart, compaction, or an interrupted call. Runs automatically when unresolved operations exist before effects, and is safe to call explicitly.',
    role: 'any',
    run: (m) => m.recover(),
    parameters: obj({}),
  },
  orca_mailbox_status: {
    label: 'Orca Mailbox Status',
    description: 'Read durable pointer info (binding role/run, recorded pending op, last delivery). No message payloads, tokens, or capabilities.',
    role: 'any',
    localReadOnly: true,
    run: async (m) => {
      const core = m.status();
      return typeof core.storeError === 'string'
        ? { status: 'unknown', error: { code: 'state_corrupt', message: core.storeError }, receipt: { core } }
        : { status: 'ok', receipt: { core } };
    },
    parameters: obj({}),
  },
  orca_plan_preflight: {
    label: 'Orca Plan Preflight',
    description: 'Run the sourced dependency preflight for a plan (Node >=20, selected runtime, Orca CLI, declared tool inventory). Missing inventory reports unknown, never fabricated.',
    role: 'any',
    parameters: obj(
      {
        plan: { type: 'string', description: 'Absolute path to the plan file; execution-requirements.json is read beside it unless requirements is given' },
        requirements: { type: 'string', description: 'Optional absolute path to an execution-requirements.json inventory' },
        orca: { type: 'string', description: 'Optional absolute path to the Orca CLI executable' },
        home: { type: 'string', description: 'Optional harness home override for skill/resource checks' },
      },
      ['plan'],
    ),
  },
};

class ToolParamError extends Error {}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stringParam(params: Record<string, unknown>, key: string, required: true): string;
function stringParam(params: Record<string, unknown>, key: string, required?: false): string | undefined;
function stringParam(params: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = params[key];
  if (value === undefined || value === null || value === '') {
    if (required) throw new ToolParamError(`missing required parameter ${key}`);
    return undefined;
  }
  if (typeof value !== 'string') throw new ToolParamError(`parameter ${key} must be a string`);
  return value;
}

function stringArrayParam(params: Record<string, unknown>, key: string): string[] | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new ToolParamError(`parameter ${key} must be an array of strings`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new ToolParamError(`parameter ${key} must be an array of strings`);
    out.push(item);
  }
  return out;
}

function numberParam(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ToolParamError(`parameter ${key} must be a non-negative number`);
  }
  return value;
}

/** Runtime-issued session identity. Never synthesized; absent means fail closed. */
function sessionIdentity(ctx: AdapterContext): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id === 'string' && id.length > 0) return id;
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (typeof file === 'string' && file.length > 0) return `file:${file}`;
  } catch {
    // A throwing session getter means unknown identity: fail closed below.
  }
  return undefined;
}

/** flag > env; always absolute or undefined. */
function configuredPath(api: ExtensionApiLike, flagName: string, envName: string): string | undefined {
  try {
    const flag = api.getFlag?.(flagName);
    if (typeof flag === 'string' && flag.length > 0) return resolve(flag);
  } catch {
    // An unreadable flag falls through to the environment.
  }
  const env = process.env[envName];
  return typeof env === 'string' && env.length > 0 ? resolve(env) : undefined;
}

interface SessionPointer {
  schemaVersion: number;
  runtime: RuntimeKind;
  sessionId: string;
  contextPath: string;
  boundAt: string;
}

function pointerPath(stateDir: string, runtime: RuntimeKind, sessionId: string): string {
  const key = createHash('sha256').update(`${runtime}:${sessionId}`).digest('hex').slice(0, 24);
  return join(stateDir, SESSIONS_DIR, `sess-${key}.json`);
}

function readPointer(path: string, runtime: RuntimeKind, sessionId: string): SessionPointer | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object') return undefined;
    const candidate = raw as Record<string, unknown>;
    if (
      candidate.schemaVersion === POINTER_VERSION &&
      candidate.runtime === runtime &&
      candidate.sessionId === sessionId &&
      typeof candidate.contextPath === 'string' &&
      isAbsolute(candidate.contextPath) &&
      typeof candidate.boundAt === 'string'
    ) {
      return {
        schemaVersion: POINTER_VERSION,
        runtime,
        sessionId,
        contextPath: candidate.contextPath,
        boundAt: candidate.boundAt,
      };
    }
  } catch {
    // Missing or corrupt pointer: the session is simply unbound.
  }
  return undefined;
}

function writePointer(stateDir: string, pointer: SessionPointer): string {
  const path = pointerPath(stateDir, pointer.runtime, pointer.sessionId);
  mkdirSync(join(stateDir, SESSIONS_DIR), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(pointer, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

function readBinding(contextPath: string): Binding {
  if (!existsSync(contextPath)) throw new ToolParamError(`binding context not found: ${contextPath}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(contextPath, 'utf8'));
  } catch {
    throw new ToolParamError(`binding context is not valid JSON: ${contextPath}`);
  }
  return validateBinding(parsed);
}

interface LoadedContext {
  binding: Binding;
  mailbox: OrcaMailbox;
  contextPath: string;
  stateDir: string;
  sessionId: string;
}

/**
 * Fresh binding load + reconcile before every mailbox tool call. Fail closed:
 * no session identity, no context, invalid binding, failed native verify, or a
 * fenced consumer all return without touching the mailbox.
 */
async function loadContext(
  api: ExtensionApiLike,
  runtime: RuntimeKind,
  ctx: AdapterContext,
  reconcile: boolean,
): Promise<LoadedContext | MailboxResult> {
  const blocked = (code: string, message: string): MailboxResult => ({ status: 'blocked', error: { code, message } });
  const sessionId = sessionIdentity(ctx);
  if (!sessionId) return blocked('no_session_identity', 'No runtime-issued session identity; refusing to resolve a mailbox binding');
  const stateDir = configuredPath(api, FLAG_STATE, ENV_STATE) ?? DEFAULT_STATE_DIR;
  const contextPath = configuredPath(api, FLAG_CONTEXT, ENV_CONTEXT) ?? readPointer(pointerPath(stateDir, runtime, sessionId), runtime, sessionId)?.contextPath;
  if (!contextPath) {
    return blocked('not_bound', `Session is not bound to an Orca mailbox. Bind with orca_mailbox_bind or launch with --${FLAG_CONTEXT} / $${ENV_CONTEXT}`);
  }
  let binding: Binding;
  try {
    binding = readBinding(contextPath);
  } catch (error) {
    return blocked('invalid_binding', messageOf(error));
  }
  const mailbox = new OrcaMailbox({ binding, stateDir, signal: ctx.signal });
  if (reconcile) {
    const snapshot = mailbox.status();
    if (typeof snapshot.storeError === 'string') {
      return { status: 'unknown', error: { code: 'state_corrupt', message: snapshot.storeError } };
    }
    if (Array.isArray(snapshot.unresolvedOps) && snapshot.unresolvedOps.length > 0) {
      const recovered = await mailbox.recover();
      if (recovered.status === 'fenced') return recovered;
    }
  }
  return { binding, mailbox, contextPath, stateDir, sessionId };
}


interface AdapterState {
  /** Reminder lines armed by lifecycle boundaries; cleared only after a successful turn. */
  pending: Set<string>;
  /** Items snapshot injected at the last announced pointer, awaiting a successful turn. */
  delivered: Set<string>;
  /** Whether the ephemeral pointer was already injected this turn. */
  announced: boolean;
}

async function runMailboxTool(
  api: ExtensionApiLike,
  hooks: AdapterHooks,
  spec: ToolSpec,
  params: Record<string, unknown>,
  ctx: AdapterContext,
): Promise<MailboxResult> {
  const loaded = await loadContext(api, hooks.runtime, ctx, !spec.localReadOnly);
  if (!('mailbox' in loaded)) return loaded;
  if (spec.role !== 'any' && loaded.binding.role !== spec.role) {
    return {
      status: 'blocked',
      error: { code: 'role_mismatch', message: `Binding role is ${loaded.binding.role}; this tool requires ${spec.role}. Role restrictions are enforced, not advisory.` },
    };
  }
  if (!spec.run) return { status: 'blocked', error: { code: 'internal', message: 'tool has no mailbox runner' } };
  return spec.run(loaded.mailbox, params);
}

async function runBind(
  api: ExtensionApiLike,
  runtime: RuntimeKind,
  params: Record<string, unknown>,
  ctx: AdapterContext,
): Promise<MailboxResult> {
  const contextParam = stringParam(params, 'context', true);
  if (!isAbsolute(contextParam)) {
    return { status: 'blocked', error: { code: 'invalid_binding', message: 'context must be an absolute path to a binding JSON file' } };
  }
  const contextPath = resolve(contextParam);
  const sessionId = sessionIdentity(ctx);
  if (!sessionId) {
    return { status: 'blocked', error: { code: 'no_session_identity', message: 'No runtime-issued session identity; cannot persist a per-session binding' } };
  }
  let binding: Binding;
  try {
    binding = readBinding(contextPath);
  } catch (error) {
    return { status: 'blocked', error: { code: 'invalid_binding', message: messageOf(error) } };
  }
  const verified = await verifyBinding(binding);
  if (verified.status !== 'ok') return verified;
  const stateDir = configuredPath(api, FLAG_STATE, ENV_STATE) ?? DEFAULT_STATE_DIR;
  const ptrPath = writePointer(stateDir, {
    schemaVersion: POINTER_VERSION,
    runtime,
    sessionId,
    contextPath,
    boundAt: new Date().toISOString(),
  });
  return {
    status: 'ok',
    receipt: { role: binding.role, runId: binding.runId, contextPath, pointerPath: ptrPath, runtime, verify: verified.receipt },
  };
}

async function runPreflight(
  api: ExtensionApiLike,
  hooks: AdapterHooks,
  params: Record<string, unknown>,
  ctx: AdapterContext,
): Promise<MailboxResult> {
  const planParam = stringParam(params, 'plan', true);
  if (!isAbsolute(planParam)) {
    return { status: 'blocked', error: { code: 'invalid_plan', message: 'plan must be an absolute path' } };
  }
  const options: PreflightOptions = {
    plan: resolve(planParam),
    runtime: hooks.runtime,
    requirements: stringParam(params, 'requirements'),
    orca: stringParam(params, 'orca'),
    home: stringParam(params, 'home'),
    cwd: typeof ctx?.cwd === 'string' ? ctx.cwd : undefined,
    registeredTools: api.getActiveTools?.(),
  };
  const report = await preflight(options);
  return { status: report.status === 'ready' ? 'ok' : 'blocked', receipt: { preflight: report } };
}

/** Safe reminder text for the ephemeral pointer. Never payloads, tokens, or extraArgs. */
function pointerText(api: ExtensionApiLike, hooks: AdapterHooks, ctx: AdapterContext, state: AdapterState): string | undefined {
  const sessionId = sessionIdentity(ctx);
  let head: string;
  if (!sessionId) {
    if (!configuredPath(api, FLAG_CONTEXT, ENV_CONTEXT)) return undefined;
    head = 'no runtime-issued session identity; mailbox tools will refuse until the runtime provides one';
  } else {
    const stateDir = configuredPath(api, FLAG_STATE, ENV_STATE) ?? DEFAULT_STATE_DIR;
    const contextPath = configuredPath(api, FLAG_CONTEXT, ENV_CONTEXT)
      ?? readPointer(pointerPath(stateDir, hooks.runtime, sessionId), hooks.runtime, sessionId)?.contextPath;
    if (!contextPath) return undefined;
    try {
      const binding = readBinding(contextPath);
      const ids = [`run ${binding.runId}`, `terminal ${binding.terminal}`];
      if (binding.taskId) ids.push(`task ${binding.taskId}`);
      if (binding.dispatchId) ids.push(`dispatch ${binding.dispatchId}`);
      head = `bound ${binding.role} (${ids.join(', ')}) via ${contextPath}`;
    } catch {
      head = `binding context at ${contextPath} is unreadable or invalid; call orca_mailbox_bind with a valid context`;
    }
  }
  const items = [...state.pending].join('; ');
  return `Orca mailbox [${hooks.runtime}]: ${head}. Pending: ${items}. Before further mailbox operations run orca_mailbox_recover and check orca_mailbox_status; a timed-out or interrupted question stays durable and unanswered — never treat silence as a reply.`;
}

function setStatus(ctx: AdapterContext, text: string | undefined): void {
  try {
    ctx?.ui?.setStatus?.('orca-mailbox', text);
  } catch {
    // Status text is advisory only.
  }
}

/**
 * Register the ten mailbox/preflight tools plus lifecycle reminders on either
 * runtime's extension API. Tools fail closed when the session has no verified
 * binding; reminders are ephemeral (display:false, re-filtered each request) and
 * never wake a settled agent or consume a Delivery.
 */
export function registerOrcaMailboxAdapter(api: ExtensionApiLike, hooks: AdapterHooks): void {
  api.registerFlag?.(FLAG_CONTEXT, {
    type: 'string',
    description: `Absolute path to the Orca mailbox binding JSON for this session (or set $${ENV_CONTEXT})`,
  });
  api.registerFlag?.(FLAG_STATE, {
    type: 'string',
    description: `Directory for Orca mailbox session pointers and core state (or set $${ENV_STATE}; default ${DEFAULT_STATE_DIR})`,
  });

  const state: AdapterState = { pending: new Set(['session entry']), delivered: new Set(), announced: false };

  const observe = (ctx: AdapterContext): void => {
    const sessionId = sessionIdentity(ctx);
    if (!sessionId) {
      setStatus(ctx, undefined);
      return;
    }
    const stateDir = configuredPath(api, FLAG_STATE, ENV_STATE) ?? DEFAULT_STATE_DIR;
    const contextPath = configuredPath(api, FLAG_CONTEXT, ENV_CONTEXT)
      ?? readPointer(pointerPath(stateDir, hooks.runtime, sessionId), hooks.runtime, sessionId)?.contextPath;
    if (!contextPath) {
      setStatus(ctx, undefined);
      return;
    }
    try {
      const binding = readBinding(contextPath);
      setStatus(ctx, `Orca mailbox: ${binding.role} @ ${binding.runId}`);
    } catch {
      setStatus(ctx, 'Orca mailbox: binding error');
    }
  };

  for (const name of hooks.sessionBoundary) {
    api.on(name as never, ((_event: unknown, ctx: AdapterContext) => {
      state.announced = false;
      state.pending.add('session boundary');
      observe(ctx);
    }) as never);
  }
  for (const name of hooks.compaction) {
    api.on(name as never, (() => {
      state.announced = false;
      state.pending.add('context compacted');
    }) as never);
  }

  // One pointer per turn: a tool-loop turn fires context per request, and each
  // repeat would re-narrate recovery. Armed items survive until a turn ends
  // without failure, so a failed turn re-announces them on the next request.
  api.on('turn_end' as never, ((event: unknown) => {
    let stop: unknown;
    if (event && typeof event === 'object' && 'message' in event) {
      const message = event.message;
      if (message && typeof message === 'object' && 'stopReason' in message) stop = message.stopReason;
    }
    if (stop === undefined && event && typeof event === 'object' && 'stopReason' in event) stop = event.stopReason;
    const failed = typeof stop === 'string' && FAILED_STOP_WORDS.some((word) => stop.toLowerCase().includes(word));
    state.announced = false;
    // A failed turn keeps the armed items so the next request re-announces them.
    if (!failed) {
      for (const item of state.delivered) state.pending.delete(item);
    }
    state.delivered.clear();
  }) as never);

  api.on('context' as never, ((event: unknown, ctx: AdapterContext) => {
    observe(ctx);
    if (!event || typeof event !== 'object' || !('messages' in event)) return;
    const { messages } = event;
    if (!Array.isArray(messages)) return;
    const filtered = messages.filter((m) => !(m && typeof m === 'object' && 'customType' in m && m.customType === POINTER_CUSTOM_TYPE));
    const pointer = pointerText(api, hooks, ctx, state);
    if (!pointer) return { messages: filtered };
    if (!state.pending.size || state.announced) return { messages: filtered };
    state.announced = true;
    state.delivered = new Set(state.pending);
    return {
      messages: [
        ...filtered,
        {
          role: 'custom',
          customType: POINTER_CUSTOM_TYPE,
          content: pointer,
          display: false,
          timestamp: Date.now(),
        },
      ],
    };
  }) as never);

  for (const [name, spec] of Object.entries(TOOLS) as [MailboxToolId, ToolSpec][]) {
    api.registerTool({
      name,
      label: spec.label,
      description: spec.description,
      parameters: spec.parameters,
      async execute(
        _toolCallId: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        _onUpdate: unknown,
        ctx: AdapterContext,
      ) {
        const toolCtx: AdapterContext = { ...ctx, signal: ctx?.signal ?? signal };
        let result: MailboxResult;
        try {
          if (name === 'orca_mailbox_bind') {
            result = await runBind(api, hooks.runtime, params ?? {}, toolCtx);
          } else if (name === 'orca_plan_preflight') {
            result = await runPreflight(api, hooks, params ?? {}, toolCtx);
          } else {
            result = await runMailboxTool(api, hooks, spec, params ?? {}, toolCtx);
          }
        } catch (error) {
          const code = error instanceof ToolParamError ? 'invalid_params' : 'tool_error';
          result = { status: error instanceof ToolParamError ? 'blocked' : 'unknown', error: { code, message: messageOf(error) } };
        }
        if (result.status === 'unknown') state.pending.add('mailbox outcome unproven');
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: result,
          ...(result.status === 'fenced' || result.status === 'unknown' ? { isError: true } : {}),
        };
      },
      ...(hooks.toolExtra?.(name) ?? {}),
    });
  }
}
