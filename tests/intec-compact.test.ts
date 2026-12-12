import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import intecCompact, {
  CAP_TOKENS,
  COMPACT_INSTRUCTIONS,
  FLOOR_TOKENS,
  STATE_ENTRY_TYPE,
  compactionEnabled,
  compactThreshold,
  cooldownPassed,
  decideCompaction,
  doneNotice,
  formatTokens,
  lastCompactState,
  startNotice,
  type CompactState,
} from '../extensions/intec-compact/index.js';

/**
 * Covers the pure trigger policy and the extension wiring through a fake pi host:
 * the same events pi emits, no agent. The cap must never fire on every turn, and the
 * opt-out must silence the extension completely.
 */

type Handler = (event: unknown, ctx: unknown) => unknown;

interface FakePi {
  pi: {
    on: (event: string, handler: Handler) => void;
    appendEntry: (customType: string, data?: unknown) => void;
  };
  emit: (event: string, payload?: unknown, ctx?: unknown) => Promise<unknown>;
  readonly entries: { type: string; customType: string; data?: unknown }[];
}

function fakePi(): FakePi {
  const handlers = new Map<string, Handler>();
  const entries: { type: string; customType: string; data?: unknown }[] = [];
  return {
    pi: {
      on: (event, handler) => {
        handlers.set(event, handler);
      },
      appendEntry: (customType, data) => {
        entries.push({ type: 'custom', customType, data });
      },
    },
    emit: async (event, payload = {}, ctx = {}) => await handlers.get(event)?.(payload, ctx),
    entries,
  };
}

interface FakeCtxOptions {
  tokens: number | null;
  contextWindow?: number;
  idle?: boolean;
  entries?: { type: string; customType: string; data?: unknown }[];
  /** Reported back to `onComplete`; `undefined` keeps the post-compaction size unknown. */
  tokensAfter?: number;
}

interface FakeCtx {
  ctx: Record<string, unknown>;
  calls: { customInstructions?: string }[];
  notices: string[];
  entries: { type: string; customType: string; data?: unknown }[];
  setTokens: (tokens: number | null) => void;
}

function fakeCtx(options: FakeCtxOptions): FakeCtx {
  const notices: string[] = [];
  const calls: { customInstructions?: string }[] = [];
  const entries = options.entries ?? [];
  let tokens = options.tokens;
  const ctx = {
    hasUI: true,
    ui: { notify: (message: string) => notices.push(message) },
    isIdle: () => options.idle ?? true,
    getContextUsage: () => ({ tokens, contextWindow: options.contextWindow ?? 1_000_000, percent: null }),
    sessionManager: { getBranch: () => entries },
    compact: (compactOptions: { customInstructions?: string }) => {
      calls.push(compactOptions);
      // pi calls `onComplete` with the real result; the fake mirrors that shape.
      (compactOptions as { onComplete?: (result: unknown) => void }).onComplete?.({
        summary: 'summary',
        firstKeptEntryId: 'entry-1',
        tokensBefore: tokens,
        estimatedTokensAfter: options.tokensAfter,
      });
    },
  };
  return {
    ctx,
    calls,
    notices,
    entries,
    setTokens: (next) => {
      tokens = next;
    },
  };
}

let previousOptOut: string | undefined;

beforeEach(() => {
  previousOptOut = process.env.INTEC_COMPACT;
  delete process.env.INTEC_COMPACT;
});

afterEach(() => {
  if (previousOptOut === undefined) delete process.env.INTEC_COMPACT;
  else process.env.INTEC_COMPACT = previousOptOut;
});

describe('compactThreshold', () => {
  it('caps a large window at 300k', () => {
    expect(compactThreshold(1_000_000)).toBe(300_000);
    expect(compactThreshold(400_000)).toBe(300_000);
    expect(compactThreshold(332_000)).toBe(300_000);
  });

  it('moves below the cap when the window is too small for cap + floor', () => {
    expect(compactThreshold(272_000)).toBe(240_000);
    expect(compactThreshold(200_000)).toBe(168_000);
    expect(compactThreshold(150_000)).toBe(118_000);
  });

  it('honours a custom cap and floor', () => {
    expect(compactThreshold(1_000_000, 150_000, 20_000)).toBe(150_000);
    expect(compactThreshold(100_000, 150_000, 20_000)).toBe(80_000);
  });

  it('returns 0 for a window that leaves no room for a response', () => {
    expect(compactThreshold(FLOOR_TOKENS)).toBe(0);
    expect(compactThreshold(8_000)).toBe(0);
    expect(compactThreshold(0)).toBe(0);
    expect(compactThreshold(Number.NaN)).toBe(0);
  });

  it('never produces a threshold that a growing context crosses on every turn', () => {
    for (const window of [200_000, 272_000, 400_000, 1_000_000]) {
      const threshold = compactThreshold(window);
      expect(threshold).toBeGreaterThan(0);
      expect(window - threshold).toBeGreaterThanOrEqual(FLOOR_TOKENS);
    }
  });
});

describe('cooldownPassed', () => {
  it('allows a first compaction with no marker', () => {
    expect(cooldownPassed(300_000, null)).toBe(true);
    expect(cooldownPassed(300_000, undefined)).toBe(true);
  });

  it('blocks until the context grew by the floor above the post-compaction size', () => {
    const last: CompactState = { baselineTokens: 290_000, outcome: 'compacted' };
    expect(cooldownPassed(300_000, last)).toBe(false);
    expect(cooldownPassed(321_999, last)).toBe(false);
    expect(cooldownPassed(322_000, last)).toBe(true);
  });
});

describe('decideCompaction', () => {
  it('compacts once the context crosses the cap', () => {
    const decision = decideCompaction({ tokens: 305_000, contextWindow: 1_000_000, enabled: true });
    expect(decision).toEqual({ compact: true, reason: 'cap', threshold: CAP_TOKENS, tokens: 305_000 });
  });

  it('stays quiet below the threshold', () => {
    expect(decideCompaction({ tokens: 299_999, contextWindow: 1_000_000, enabled: true }).reason).toBe(
      'below-threshold',
    );
    expect(decideCompaction({ tokens: 240_000, contextWindow: 272_000, enabled: true }).compact).toBe(true);
    expect(decideCompaction({ tokens: 239_999, contextWindow: 272_000, enabled: true }).reason).toBe(
      'below-threshold',
    );
  });

  it('skips while the usage or the window is unknown', () => {
    expect(decideCompaction({ tokens: null, contextWindow: 1_000_000, enabled: true }).reason).toBe('unknown-usage');
    expect(decideCompaction({ tokens: 400_000, contextWindow: 0, enabled: true }).reason).toBe('no-window');
  });

  it('blocks a second compaction below the cooldown growth', () => {
    const last: CompactState = { baselineTokens: 290_000, outcome: 'compacted' };
    const blocked = decideCompaction({ tokens: 302_000, contextWindow: 1_000_000, last, enabled: true });
    expect(blocked.compact).toBe(false);
    expect(blocked.reason).toBe('cooldown');

    const allowed = decideCompaction({ tokens: 325_000, contextWindow: 1_000_000, last, enabled: true });
    expect(allowed.compact).toBe(true);
    expect(allowed.reason).toBe('cap');
  });

  it('applies the cooldown to a small window too', () => {
    const last: CompactState = { baselineTokens: 150_000, outcome: 'compacted' };
    expect(decideCompaction({ tokens: 170_000, contextWindow: 200_000, last, enabled: true }).reason).toBe('cooldown');
    expect(decideCompaction({ tokens: 183_000, contextWindow: 200_000, last, enabled: true }).compact).toBe(true);
  });
});

describe('INTEC_COMPACT=off', () => {
  it('reads the opt-out at use time, case-insensitively', () => {
    expect(compactionEnabled({})).toBe(true);
    expect(compactionEnabled({ INTEC_COMPACT: 'on' })).toBe(true);
    expect(compactionEnabled({ INTEC_COMPACT: 'OFF' })).toBe(false);
    expect(compactionEnabled({ INTEC_COMPACT: ' off ' })).toBe(false);
  });

  it('disables the decision and the runtime', async () => {
    process.env.INTEC_COMPACT = 'Off';
    expect(decideCompaction({ tokens: 900_000, contextWindow: 1_000_000 }).reason).toBe('disabled');

    const host = fakePi();
    intecCompact(host.pi);
    const live = fakeCtx({ tokens: 900_000 });
    await host.emit('agent_settled', {}, live.ctx);
    expect(live.calls).toHaveLength(0);
    expect(live.notices).toEqual([]);
  });
});

describe('state marker', () => {
  it('reads the newest marker and ignores other custom entries', () => {
    const entries = [
      { type: 'custom', customType: 'pi-todo-state', data: { tasks: [] } },
      { type: 'custom', customType: STATE_ENTRY_TYPE, data: { baselineTokens: 58_000, outcome: 'compacted' } },
      { type: 'message', role: 'user' },
      { type: 'custom', customType: STATE_ENTRY_TYPE, data: { baselineTokens: 61_000, outcome: 'failed' } },
      { type: 'custom', customType: STATE_ENTRY_TYPE, data: { baselineTokens: 'nope' } },
    ];
    expect(lastCompactState(entries)).toEqual({ baselineTokens: 61_000, outcome: 'failed', at: undefined });
    expect(lastCompactState([])).toBeNull();
    expect(lastCompactState([{ type: 'custom', customType: 'other' }])).toBeNull();
  });

  it('formats token counts and one-line notices', () => {
    expect(formatTokens(305_000)).toBe('305k');
    expect(formatTokens(58_000)).toBe('58k');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(null)).toBe('?');
    expect(startNotice(305_000, 300_000)).toBe('intec-compact: context 305k ≥ cap 300k → compacting…');
    expect(doneNotice(305_000, 58_000)).toBe('intec-compact: compacting done: 305k → 58k');
    expect(doneNotice(305_000, null)).toBe('intec-compact: compacting done: 305k → ?');
  });
});

describe('extension wiring', () => {
  it('compacts at a settled run above the cap and records the marker', async () => {
    const host = fakePi();
    intecCompact(host.pi);
    const live = fakeCtx({ tokens: 305_000, tokensAfter: 58_000 });

    await host.emit('agent_settled', {}, live.ctx);

    expect(live.calls).toHaveLength(1);
    expect(live.calls[0].customInstructions).toBe(COMPACT_INSTRUCTIONS);
    expect(live.notices).toEqual([
      'intec-compact: context 305k ≥ cap 300k → compacting…',
      'intec-compact: compacting done: 305k → 58k',
    ]);
    expect(host.entries).toEqual([
      {
        type: 'custom',
        customType: STATE_ENTRY_TYPE,
        data: { baselineTokens: 58_000, outcome: 'compacted', at: expect.any(String) },
      },
    ]);
  });

  it('waits for growth above the post-compaction size before compacting again', async () => {
    const host = fakePi();
    intecCompact(host.pi);
    const live = fakeCtx({ tokens: 305_000, tokensAfter: 290_000, entries: host.entries });

    await host.emit('agent_settled', {}, live.ctx);
    expect(live.calls).toHaveLength(1);

    // The marker survives on the branch, so the next settle sees the post-compaction size.
    live.setTokens(310_000);
    await host.emit('agent_settled', {}, live.ctx);
    expect(live.calls).toHaveLength(1);

    live.setTokens(325_000);
    await host.emit('agent_settled', {}, live.ctx);
    expect(live.calls).toHaveLength(2);
  });

  it('never compacts while the agent is busy or while pi is compacting', async () => {
    const host = fakePi();
    intecCompact(host.pi);

    const busy = fakeCtx({ tokens: 900_000, idle: false });
    await host.emit('agent_settled', {}, busy.ctx);
    expect(busy.calls).toHaveLength(0);

    const piCompacting = fakeCtx({ tokens: 900_000, idle: false });
    await host.emit('session_before_compact', {}, piCompacting.ctx);
    await host.emit('agent_settled', {}, piCompacting.ctx);
    expect(piCompacting.calls).toHaveLength(0);
  });

  it('drops a stale compaction gate instead of going silent for the process', async () => {
    const host = fakePi();
    intecCompact(host.pi);
    const live = fakeCtx({ tokens: 400_000 });

    // pi announced a compaction that never reported success or failure.
    await host.emit('session_before_compact', {}, live.ctx);
    await host.emit('agent_settled', {}, live.ctx);
    expect(live.calls).toHaveLength(1);
  });

  it('keeps the pre-compaction size as the baseline when the result omits the estimate', async () => {
    const host = fakePi();
    intecCompact(host.pi);
    const live = fakeCtx({ tokens: 305_000 });

    await host.emit('agent_settled', {}, live.ctx);
    expect(lastCompactState(host.entries)).toEqual({
      baselineTokens: 305_000,
      outcome: 'compacted',
      at: expect.any(String),
    });
    expect(live.notices).toEqual([
      'intec-compact: context 305k ≥ cap 300k → compacting…',
      'intec-compact: compacting done: 305k → ?',
    ]);
  });

  it('leaves recovery to pi after its own compaction failed', async () => {
    const host = fakePi();
    intecCompact(host.pi);
    const live = fakeCtx({ tokens: 305_000, entries: host.entries });

    await host.emit('session_compact_failed', { errorMessage: 'provider overloaded' }, live.ctx);
    expect(live.notices).toEqual(['intec-compact: compacting failed: provider overloaded']);

    live.setTokens(310_000);
    await host.emit('agent_settled', {}, live.ctx);
    expect(live.calls).toHaveLength(0);

    live.setTokens(340_000);
    await host.emit('agent_settled', {}, live.ctx);
    expect(live.calls).toHaveLength(1);
  });

  it('does not report a session that pi considers too small to compact', async () => {
    const host = fakePi();
    intecCompact(host.pi);
    const live = fakeCtx({ tokens: 400_000 });
    (live.ctx as { compact: (options: { onError?: (error: Error) => void }) => void }).compact = (options) => {
      options.onError?.(new Error('Nothing to compact (session too small)'));
    };

    await host.emit('agent_settled', {}, live.ctx);
    expect(live.notices).toEqual(['intec-compact: context 400k ≥ cap 300k → compacting…']);
    expect(lastCompactState(host.entries)).toEqual({
      baselineTokens: 400_000,
      outcome: 'failed',
      at: expect.any(String),
    });
  });
});
