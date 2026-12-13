/**
 * intec-compact: compacts a pi session as soon as its context crosses an absolute cap, so a
 * long worker or PM session stays cheap instead of growing to the model window.
 *
 * pi already compacts at `contextWindow - compaction.reserveTokens`, which on a 1M-token model
 * is close to a million tokens. This extension adds an earlier, absolute cap:
 * `min(CAP, contextWindow - FLOOR)`. A model whose window is below `CAP + FLOOR` compacts at
 * `window - FLOOR`, so the threshold always keeps room for one assistant response.
 *
 * The trigger runs at a settled run boundary (`agent_settled`) only: `ctx.compact()` aborts the
 * active run first, so compacting between the turns of an autonomous run would end that run.
 * Inside one long run pi's own threshold compaction still protects the model window.
 */

type Handler = (event: any, ctx: any) => unknown;

// Minimal structural types: the extension runs under pi's jiti loader, where importing pi's
// own type package from this repo would not resolve.
interface PiLike {
  on(event: string, handler: Handler): void;
  appendEntry?: (customType: string, data?: unknown) => unknown;
}

/** Context tokens above which the session is compacted, whatever the model window allows. */
export const CAP_TOKENS = 300_000;
/** Room kept free below the model window for the next response and the summary request. */
export const FLOOR_TOKENS = 32_000;
/** Recent tokens the operator should keep; the extension API cannot set this itself. */
export const KEEP_RECENT_TOKENS = 40_000;
/** Session entry that carries the cooldown marker across reloads. */
export const STATE_ENTRY_TYPE = 'intec-compact-state';
/** Short summary guidance: constraints, paths and verify commands must survive compaction. */
export const COMPACT_INSTRUCTIONS =
  'Keep the objective, its constraints, open decisions, file paths and verify commands verbatim.';

export interface ContextUsageLike {
  tokens: number | null;
  contextWindow: number;
  percent?: number | null;
}

export interface CompactionResultLike {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

/**
 * Marker written after a compaction or a failed one, used to rate-limit the next trigger.
 * It holds the context size the next compaction must grow `floor` tokens above: the
 * post-compaction size when the result reports it, otherwise the pre-compaction size, which
 * is conservative but never lets two compactions run back to back.
 */
export interface CompactState {
  baselineTokens: number;
  outcome: 'compacted' | 'failed';
  at?: string;
}

export type CompactReason =
  | 'cap'
  | 'disabled'
  | 'no-window'
  | 'unknown-usage'
  | 'below-threshold'
  | 'cooldown';

export interface CompactDecision {
  compact: boolean;
  reason: CompactReason;
  /** Effective threshold for this model window. `0` means "no early compaction". */
  threshold: number;
  tokens: number | null;
}

export interface CompactPolicyInput {
  tokens: number | null | undefined;
  contextWindow: number;
  last?: CompactState | null;
  enabled?: boolean;
  cap?: number;
  floor?: number;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `INTEC_COMPACT=off` (any case) disables the extension; read at use time, never cached. */
export function compactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.INTEC_COMPACT;
  return typeof raw !== 'string' || raw.trim().toLowerCase() !== 'off';
}

/**
 * `min(cap, window - floor)`, never negative: a window at or below the floor leaves no room for
 * a response, so `0` hands that model back to pi's own compaction instead of firing every turn.
 */
export function compactThreshold(contextWindow: number, cap = CAP_TOKENS, floor = FLOOR_TOKENS): number {
  const window = finiteOrNull(contextWindow);
  if (window === null || window <= 0) return 0;
  if (window <= floor) return 0;
  return Math.min(cap, Math.floor(window) - floor);
}

/** True when the context has grown far enough above the last compaction to compact again. */
export function cooldownPassed(tokens: number, last: CompactState | null | undefined, floor = FLOOR_TOKENS): boolean {
  const baseline = finiteOrNull(last?.baselineTokens);
  if (baseline === null) return true;
  return tokens >= baseline + floor;
}

/** Pure trigger policy: threshold, opt-out, unknown usage and cooldown in one decision. */
export function decideCompaction(input: CompactPolicyInput): CompactDecision {
  const threshold = compactThreshold(input.contextWindow, input.cap, input.floor);
  const tokens = finiteOrNull(input.tokens);
  const enabled = input.enabled ?? compactionEnabled();
  if (!enabled) return { compact: false, reason: 'disabled', threshold, tokens };
  if (threshold <= 0) return { compact: false, reason: 'no-window', threshold, tokens };
  if (tokens === null) return { compact: false, reason: 'unknown-usage', threshold, tokens };
  if (tokens < threshold) return { compact: false, reason: 'below-threshold', threshold, tokens };
  if (!cooldownPassed(tokens, input.last, input.floor ?? FLOOR_TOKENS)) {
    return { compact: false, reason: 'cooldown', threshold, tokens };
  }
  return { compact: true, reason: 'cap', threshold, tokens };
}

/** Newest `intec-compact-state` entry on the branch, or null when the session has none. */
export function lastCompactState(entries: readonly unknown[]): CompactState | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | null;
    if (!entry || entry.type !== 'custom' || entry.customType !== STATE_ENTRY_TYPE) continue;
    const data = entry.data as Partial<CompactState> | undefined;
    const baselineTokens = finiteOrNull(data?.baselineTokens);
    if (baselineTokens === null) continue;
    return {
      baselineTokens,
      outcome: data?.outcome === 'failed' ? 'failed' : 'compacted',
      at: typeof data?.at === 'string' ? data.at : undefined,
    };
  }
  return null;
}

/** `305000` -> `305k`, `58000` -> `58k`; unknown stays `?` instead of inventing a number. */
export function formatTokens(value: number | null | undefined): string {
  const tokens = finiteOrNull(value);
  if (tokens === null) return '?';
  if (Math.abs(tokens) < 1000) return String(Math.round(tokens));
  return `${Math.round(tokens / 1000)}k`;
}

export function startNotice(tokens: number, threshold: number): string {
  return `intec-compact: context ${formatTokens(tokens)} ≥ cap ${formatTokens(threshold)} → compacting…`;
}

export function doneNotice(before: number | null | undefined, after: number | null | undefined): string {
  return `intec-compact: compacting done: ${formatTokens(before)} → ${formatTokens(after)}`;
}

export function failedNotice(reason: string): string {
  return `intec-compact: compacting failed: ${reason}`;
}

/** Pi's own "there was nothing left to do" errors are not worth a line per settle. */
function isNoopCompactionError(message: string): boolean {
  return /nothing to compact|already compacted/i.test(message);
}

/** Session entries of the active branch, or an empty list when pi cannot provide them. */
function branchEntries(ctx: any): unknown[] {
  if (typeof ctx?.sessionManager?.getBranch !== 'function') return [];
  const entries = ctx.sessionManager.getBranch();
  return Array.isArray(entries) ? entries : [];
}

function usageOf(ctx: any): ContextUsageLike | null {
  if (typeof ctx?.getContextUsage !== 'function') return null;
  const usage = ctx.getContextUsage();
  if (!usage || typeof usage !== 'object') return null;
  return usage as ContextUsageLike;
}

/** One line per trigger: the TUI notification when there is a UI, stderr for worker logs. */
function notice(ctx: any, text: string): void {
  if (ctx?.hasUI !== false && typeof ctx?.ui?.notify === 'function') {
    ctx.ui.notify(text, 'info');
    return;
  }
  process.stderr.write(`${text}\n`);
}

export default function intecCompact(pi: PiLike): void {
  // A manual, threshold or overflow compaction is running: never start a second one.
  let compacting = false;
  // Cached when this extension starts a compaction, so its callbacks can report the pair.
  let pendingBefore: number | null = null;

  function record(baselineTokens: number, outcome: CompactState['outcome']): void {
    if (typeof pi.appendEntry !== 'function') return;
    const data: CompactState = {
      baselineTokens,
      outcome,
      at: new Date().toISOString(),
    };
    try {
      pi.appendEntry(STATE_ENTRY_TYPE, data);
    } catch {
      // A missing or read-only session must never break the agent turn.
    }
  }

  function check(ctx: any): void {
    if (compacting) {
      // Our own attempt is still in flight: wait for its callback.
      if (pendingBefore !== null) return;
      // Someone else's compaction never reported back and pi is idle again: drop the stale
      // latch instead of going silent for the rest of the process.
      if (typeof ctx?.isIdle === 'function' && !ctx.isIdle()) return;
      compacting = false;
    }
    if (!compactionEnabled()) return;
    if (typeof ctx?.compact !== 'function') return;
    // `ctx.compact()` aborts the active run, so only an idle session may be compacted here.
    if (typeof ctx.isIdle === 'function' && !ctx.isIdle()) return;
    const usage = usageOf(ctx);
    const decision = decideCompaction({
      tokens: usage?.tokens ?? null,
      contextWindow: usage?.contextWindow ?? 0,
      last: lastCompactState(branchEntries(ctx)),
    });
    if (!decision.compact || decision.tokens === null) return;

    compacting = true;
    pendingBefore = decision.tokens;
    notice(ctx, startNotice(decision.tokens, decision.threshold));
    ctx.compact({
      customInstructions: COMPACT_INSTRUCTIONS,
      onComplete: (result: CompactionResultLike | undefined) => {
        compacting = false;
        const before = finiteOrNull(result?.tokensBefore) ?? pendingBefore;
        const after = finiteOrNull(result?.estimatedTokensAfter);
        pendingBefore = null;
        const baseline = after ?? before;
        if (baseline !== null) record(baseline, 'compacted');
        notice(ctx, doneNotice(before, after));
      },
      onError: (error: Error) => {
        compacting = false;
        const before = pendingBefore;
        pendingBefore = null;
        // Keep the failed size as the cooldown baseline so the next attempt waits for growth.
        if (before !== null) record(before, 'failed');
        const message = typeof error?.message === 'string' ? error.message : String(error);
        if (isNoopCompactionError(message)) return;
        notice(ctx, failedNotice(message));
      },
    });
  }

  pi.on('agent_settled', (_event: any, ctx: any) => {
    check(ctx);
  });

  // pi's own compaction (manual, threshold, overflow) must not be raced.
  pi.on('session_before_compact', () => {
    compacting = true;
  });

  pi.on('session_compact', () => {
    // The success path of this extension is reported from `onComplete`; this only clears the gate.
    compacting = false;
  });

  pi.on('session_compact_failed', (event: any, ctx: any) => {
    const ours = pendingBefore !== null;
    compacting = false;
    // onError owns the notice and the marker of our own attempt. A foreign failure landing in
    // that window is rare and is covered by that same marker.
    if (ours) return;
    // `pi` owns the recovery; the marker only stops this extension retrying in the same spot.
    const tokens = finiteOrNull(usageOf(ctx)?.tokens);
    if (tokens !== null) record(tokens, 'failed');
    const reason = typeof event?.errorMessage === 'string' ? event.errorMessage : 'compaction failed';
    if (event?.aborted === true) return;
    notice(ctx, failedNotice(reason));
  });
}
