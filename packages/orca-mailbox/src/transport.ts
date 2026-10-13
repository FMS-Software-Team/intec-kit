import { runCommand } from './process.js';
import type { Binding, CommandResult } from './types.js';

/**
 * Thin, deterministic wrapper over the Orca CLI. Every call goes through
 * runCommand with no shell and no retries. Receipt parsing is strict: a
 * transport layer that cannot produce one JSON receipt yields an `unknown`
 * verdict — never a successful mutation, never approval.
 */

export interface ReceiptError {
  code: string;
  message: string;
  data?: unknown;
}

export interface OrcaReceipt {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: ReceiptError;
  runtimeId?: string | null;
}

export type TransportVerdict =
  | { kind: 'ok'; result: Record<string, unknown>; receipt: OrcaReceipt }
  | { kind: 'fenced'; code: string; message: string; receipt?: OrcaReceipt }
  | { kind: 'blocked'; code: string; message: string; receipt?: OrcaReceipt }
  | { kind: 'unknown'; code: string; message: string; receipt?: OrcaReceipt };

/** Error codes that prove the caller's orchestration authority is gone. */
const FENCED_CODES: Record<string, true> = { consumer_fenced: true };

/**
 * Error codes that prove the command did NOT take effect (safe failure).
 * Everything else that is not ok=true stays `unknown` — a lost or
 * unparseable response never authorizes assuming either outcome.
 */
const SAFE_FAILURE_CODES: Record<string, true> = {
  invalid_argument: true,
  run_not_found: true,
  task_not_found: true,
  dispatch_not_found: true,
  request_mismatch: true,
  legacy_read_only: true,
  dispatch_inactive: true,
};

export function parseReceipt(raw: string): OrcaReceipt | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const receipt: OrcaReceipt = { ok: obj.ok === true };
  if (obj.result !== null && typeof obj.result === 'object' && !Array.isArray(obj.result)) {
    receipt.result = obj.result as Record<string, unknown>;
  } else if (obj.result !== undefined) {
    receipt.result = { value: obj.result };
  }
  if (obj.error !== null && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
    const err = obj.error as Record<string, unknown>;
    receipt.error = {
      code: typeof err.code === 'string' ? err.code : 'unknown_error',
      message: typeof err.message === 'string' ? err.message : '',
      ...(err.data !== undefined ? { data: err.data } : {}),
    };
  }
  if (obj._meta !== null && typeof obj._meta === 'object' && !Array.isArray(obj._meta)) {
    const meta = obj._meta as Record<string, unknown>;
    receipt.runtimeId = typeof meta.runtimeId === 'string' ? meta.runtimeId : null;
  }
  return receipt;
}

/**
 * Classify one completed process run into the verdict the core acts on.
 * `consumer_fenced` is surfaced as its own kind so the core can permanently
 * fence local state; only receipt error codes on the SAFE list count as a
 * proven non-effect. A non-zero exit without a receipt, a timeout, or an
 * unparseable body is `unknown` — the mutation may or may not have landed.
 */
export function classifyResult(command: CommandResult): TransportVerdict {
  if (command.aborted === true) {
    return {
      kind: 'unknown',
      code: 'aborted',
      message: 'Caller aborted the command; the native outcome is unproven and may still land.',
    };
  }
  if (command.timedOut) {
    return {
      kind: 'unknown',
      code: 'process_timeout',
      message: 'Orca CLI exceeded the local process timeout; mutation outcome is unproven.',
    };
  }
  const parsed = command.receipt ? parseReceipt(JSON.stringify(command.receipt)) : undefined;
  if (!parsed) {
    return {
      kind: 'unknown',
      code: 'receipt_unparseable',
      message:
        `Orca CLI exited ${command.exitCode} without a JSON receipt` +
        (command.stderr ? `: ${command.stderr.slice(0, 200)}` : ''),
    };
  }
  if (parsed.ok && parsed.result !== undefined) {
    return { kind: 'ok', result: parsed.result, receipt: parsed };
  }
  if (!parsed.ok && parsed.error) {
    const { code, message } = parsed.error;
    if (FENCED_CODES[code]) {
      return { kind: 'fenced', code, message, receipt: parsed };
    }
    if (SAFE_FAILURE_CODES[code]) {
      return { kind: 'blocked', code, message, receipt: parsed };
    }
    return {
      kind: 'unknown',
      code: `receipt_error:${code}`,
      message,
      receipt: parsed,
    };
  }
  // ok:true without a result object, or a receipt with neither field: the
  // protocol contract was not honoured, so the outcome cannot be trusted.
  return {
    kind: 'unknown',
    code: 'receipt_incomplete',
    message: `Orca receipt was ${parsed.ok ? 'ok but carried no result' : 'malformed'}.`,
  };
}

export interface InvokeOptions {
  cwd: string;
  timeoutMs: number;
  /**
   * Extra routing/capability flags from the live binding (already allowlisted
   * by validateBinding). Passed verbatim, never reconstructed or logged.
   */
  extraArgs?: string[];
  /** Caller cancellation: kills the owned subprocess; verdict is unknown. */
  signal?: AbortSignal;
}

/**
 * Invoke the Orca CLI with `--json`. The caller supplies the full argument
 * vector for the command; this wrapper appends `--json` and the binding's
 * verbatim extraArgs, then classifies the outcome. No retry, ever.
 */
export async function invokeOrca(
  binding: Binding,
  args: string[],
  options: InvokeOptions,
): Promise<{ command: CommandResult; verdict: TransportVerdict }> {
  const fullArgs = [...args, '--json', ...(options.extraArgs ?? binding.extraArgs ?? [])];
  const command = await runCommand(binding.orca, fullArgs, {
    cwd: binding.cwd,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  return { command, verdict: classifyResult(command) };
}
