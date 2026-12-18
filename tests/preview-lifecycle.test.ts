import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  JOURNAL_MAX_AGE_DAYS,
  JOURNAL_MAX_BYTES,
  PREVIEW_COUNTER_CAPS,
  PREVIEW_STATES,
  PreviewTransitionError,
  appendJournalEntry,
  blankPreviewData,
  canTransition,
  loadTodosTolerant,
  parseJournalLines,
  parsePreviewData,
  previewJournalPath,
  projectPreviewState,
  readJournalTail,
  recordPhaseTransitionTiming,
  resetCountersOnTransition,
  transitionPreviewState,
  type PreviewState,
  type TodoItemWithPreview,
  type TodoQueueWithPreview,
} from '../src/preview-lifecycle.js';
import { loadTodos, saveTodos } from '../src/todos/store.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-preview-life-'));
  fs.mkdirSync(path.join(home, '.config', 'intec'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function makeItem(overrides: Partial<TodoItemWithPreview> = {}): TodoItemWithPreview {
  return {
    id: 116,
    projects: ['demo-web'],
    agent: 'pi',
    model: 'litellm/default',
    effort: null,
    name: 'preview-test',
    brief: 'Test brief',
    after: [],
    state: 'ready',
    createdAt: '2026-12-10T00:00:00.000Z',
    worktreePath: '/tmp/wt-116',
    orcaSessionId: null,
    operationId: null,
    branch: 'feat/116',
    error: null,
    ...overrides,
  };
}

describe('preview-lifecycle (AC-23, AC-24, AC-25, GAP-10)', () => {
  it('AC-23: projects all 13 PreviewStates cleanly and handles legacy phases & an old blocked review', () => {
    const queue: Pick<TodoQueueWithPreview, 'defaults'> = {
      defaults: { agent: 'pi', model: null, effort: null },
    };
    // A queue written while intec still reviewed: the blocked review becomes a blocked todo on load.
    const file = path.join(home, '.config', 'intec', 'todos.yaml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, YAML.stringify({
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', review: { enabled: true } },
      items: [{
        id: 9, projects: ['be'], agent: 'pi', name: 'old-review', brief: 'b', after: [], state: 'done',
        createdAt: '2026-12-01T00:00:00.000Z', worktreePath: '/w/9', orcaSessionId: null, operationId: null,
        branch: 'old-review', error: null,
        preview: { ...blankPreviewData(), phase: 'reviewing' },
        review: { state: 'blocked', round: 2, attempt: 1, messages: [], error: 'thiếu test' },
      }],
    }));
    const migrated = loadTodosTolerant(home).items[0];
    expect(migrated.state).toBe('blocked');
    expect(migrated.error).toContain('thiếu test');
    expect(migrated.error).toContain('intec todo unblock 9');
    expect(migrated).not.toHaveProperty('review');

    const cases: { name: string; item: TodoItemWithPreview; expected: PreviewState }[] = [
      { name: 'ready -> queued', item: makeItem({ state: 'ready' }), expected: 'queued' },
      { name: 'verify-queued -> queued', item: makeItem({ state: 'verify-queued' }), expected: 'queued' },
      { name: 'work-done queued -> queued', item: makeItem({ state: 'work-done', preview: { ...blankPreviewData(), phase: 'queued' } }), expected: 'queued' },
      { name: 'running -> running', item: makeItem({ state: 'running' }), expected: 'running' },
      { name: 'dispatching -> running', item: makeItem({ state: 'dispatching' }), expected: 'running' },
      { name: 'work-done linting -> linting', item: makeItem({ state: 'work-done', preview: { ...blankPreviewData(), phase: 'linting' } }), expected: 'linting' },
      { name: 'work-done fixing -> fixing', item: makeItem({ state: 'work-done', preview: { ...blankPreviewData(), phase: 'fixing' } }), expected: 'fixing' },
      { name: 'running fixing -> fixing', item: makeItem({ state: 'running', preview: { ...blankPreviewData(), phase: 'fixing' } }), expected: 'fixing' },
      { name: 'work-done building -> building', item: makeItem({ state: 'work-done', preview: { ...blankPreviewData(), phase: 'building' } }), expected: 'building' },
      { name: 'work-done starting -> starting', item: makeItem({ state: 'work-done', preview: { ...blankPreviewData(), phase: 'starting' } }), expected: 'starting' },
      { name: 'work-done testing -> testing', item: makeItem({ state: 'work-done', preview: { ...blankPreviewData(), phase: 'testing' } }), expected: 'testing' },
      { name: 'non-preview work-done -> testing', item: makeItem({ state: 'work-done', preview: undefined }), expected: 'testing' },
      { name: 'done phase testing -> ready (no review gate)', item: makeItem({ state: 'done', preview: { ...blankPreviewData(), phase: 'testing' } }), expected: 'ready' },
      { name: 'done phase reviewing -> reviewing', item: makeItem({ state: 'done', preview: { ...blankPreviewData(), phase: 'reviewing' } }), expected: 'reviewing' },
      { name: 'done phase pr_open -> pr_open', item: makeItem({ state: 'done', preview: { ...blankPreviewData(), phase: 'pr_open' } }), expected: 'pr_open' },
      { name: 'done phase ready -> ready', item: makeItem({ state: 'done', preview: { ...blankPreviewData(), phase: 'ready' } }), expected: 'ready' },
      { name: 'done non-preview -> ready', item: makeItem({ state: 'done', preview: undefined }), expected: 'ready' },
      { name: 'blocked -> blocked', item: makeItem({ state: 'blocked' }), expected: 'blocked' },
      { name: 'failed -> blocked', item: makeItem({ state: 'failed' }), expected: 'blocked' },
      { name: 'old blocked review, migrated on load -> blocked', item: migrated, expected: 'blocked' },
      { name: 'done phase merged -> merged', item: makeItem({ state: 'done', preview: { ...blankPreviewData(), phase: 'merged' } }), expected: 'merged' },
      { name: 'approved -> merged', item: makeItem({ state: 'approved' }), expected: 'merged' },
      { name: 'cancelled -> cancelled', item: makeItem({ state: 'cancelled' }), expected: 'cancelled' },
    ];

    const seen = new Set<PreviewState>();
    for (const c of cases) {
      const projected = projectPreviewState(c.item, queue);
      expect(projected, c.name).toBe(c.expected);
      seen.add(projected);
    }
    expect([...seen].sort()).toEqual([...PREVIEW_STATES].sort());

    // Legacy phase read migrations (GAP-01)
    expect(parsePreviewData({ phase: 'pr-draft' })?.phase).toBe('building');
    expect(parsePreviewData({ phase: 'preview-building' })?.phase).toBe('building');
    expect(parsePreviewData({ phase: 'ai-testing' })?.phase).toBe('testing');
    expect(parsePreviewData({ phase: 'pr-ready' })?.phase).toBe('ready');
  });

  it('AC-23(a): deleting or editing preview-journal.jsonl does not alter projected state', () => {
    const item = makeItem({
      state: 'work-done',
      preview: { ...blankPreviewData(), phase: 'testing', round: 2 },
    });
    expect(projectPreviewState(item)).toBe('testing');

    // Write journal with misleading state, then delete it
    fs.writeFileSync(
      previewJournalPath(home),
      `${JSON.stringify({ todo: 116, from: 'testing', to: 'ready', at: '2026-12-10T01:00:00Z', actor: 'queue', reason: 'fake', round: 2 })}\n`,
    );
    expect(projectPreviewState(item)).toBe('testing');

    fs.rmSync(previewJournalPath(home), { force: true });
    expect(projectPreviewState(item)).toBe('testing');
  });

  it('AC-23(b): loadTodosTolerant and parsePreviewData tolerate unknown state, phase, and blockedReason without dropping todo', () => {
    const warnings: string[] = [];
    const todosFile = path.join(home, '.config', 'intec', 'todos.yaml');
    fs.writeFileSync(
      todosFile,
      YAML.stringify({
        version: 1,
        maxParallel: 2,
        items: [
          {
            id: 201,
            projects: ['demo-web'],
            agent: 'pi',
            model: null,
            effort: null,
            name: 'future-state-todo',
            brief: 'Future state',
            after: [],
            state: 'future-alien-state',
            createdAt: '2026-12-10T00:00:00.000Z',
            worktreePath: null,
            orcaSessionId: null,
            operationId: null,
            branch: null,
            error: null,
            preview: {
              phase: 'quantum-testing',
              round: 1,
              maxRounds: 3,
              counters: { test: 0, lint: 0, ci: 0 },
              blockedReason: 'cosmic-ray',
            },
          },
        ],
      }),
    );

    const loaded = loadTodosTolerant(home, { onWarn: (m) => warnings.push(m) });
    expect(loaded.items).toHaveLength(1);
    expect(loaded.items[0].id).toBe(201);
    expect(loaded.items[0].preview?.phase).toBe('queued');
    expect(loaded.items[0].preview?.blockedReason).toBe('infrastructure');
    expect(warnings.length).toBeGreaterThanOrEqual(3);
    expect(() => projectPreviewState(loaded.items[0])).not.toThrow();

    // Corrupt JSONL lines are tolerated without throwing
    const jWarnings: string[] = [];
    const parsed = parseJournalLines('not-json\n{"todo":1}\n{"todo":201,"from":"queued","to":"running","at":"2026-12-10T00:00:00Z","actor":"queue","reason":"ok","round":1}\n', (m) => jWarnings.push(m));
    expect(parsed).toHaveLength(1);
    expect(jWarnings).toHaveLength(2);
  });

  it('AC-23(c): supports blocked -> queued on retry and <any except merged> -> cancelled', () => {
    const blockedItem = makeItem({
      state: 'blocked',
      preview: {
        ...blankPreviewData(),
        phase: 'testing',
        round: 2,
        counters: { test: 3, lint: 2, ci: 0 },
        blockedReason: 'test-fail',
        blockedMessage: 'exhausted rounds',
      },
    });
    const res = transitionPreviewState({
      home,
      item: blockedItem,
      to: 'queued',
      actor: 'dashboard',
      reason: 'manual retry',
    });
    expect(res.from).toBe('blocked');
    expect(res.to).toBe('queued');
    expect(projectPreviewState(blockedItem)).toBe('queued');
    expect(blockedItem.preview?.blockedReason).toBeUndefined();
    expect(blockedItem.preview?.blockedMessage).toBeUndefined();
    expect(blockedItem.preview?.counters).toEqual({ test: 0, lint: 0, ci: 0 });

    // Every non-merged state can transition to cancelled; merged cannot
    const activeStates: PreviewState[] = [
      'queued', 'running', 'linting', 'fixing', 'building',
      'starting', 'testing', 'reviewing', 'pr_open', 'ready', 'blocked',
    ];
    for (const s of activeStates) {
      expect(canTransition(s, 'cancelled'), `${s} -> cancelled`).toBe(true);
    }
    expect(canTransition('merged', 'cancelled')).toBe(false);
    expect(canTransition('cancelled', 'queued')).toBe(false);
  });

  it('AC-24(a)(b): invalid transition throws PreviewTransitionError (INVALID_TRANSITION) and 100 identical writes produce 1 journal line', () => {
    const item = makeItem({ state: 'ready', preview: { ...blankPreviewData(), phase: 'queued', round: 1 } });
    expect(() =>
      transitionPreviewState({ home, item, to: 'ready', actor: 'queue' }),
    ).toThrow(PreviewTransitionError);

    try {
      transitionPreviewState({ home, item, to: 'ready', actor: 'queue' });
    } catch (e) {
      expect(e).toBeInstanceOf(PreviewTransitionError);
      expect((e as PreviewTransitionError).code).toBe('INVALID_TRANSITION');
    }
    expect(projectPreviewState(item)).toBe('queued');

    // Valid transition + 100 identical idempotent transitions
    transitionPreviewState({ home, item, to: 'running', actor: 'queue', reason: 'dispatched', now: 1_700_000_000_000 });
    for (let i = 0; i < 100; i++) {
      const rep = transitionPreviewState({
        home,
        item,
        from: 'queued',
        to: 'running',
        actor: 'queue',
        reason: 'dispatched',
        now: 1_700_000_000_000 + i,
      });
      expect(rep.journalWritten).toBe(false);
    }
    const entries = readJournalTail(home, { limit: 0 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ todo: 116, from: 'queued', to: 'running', actor: 'queue', round: 1 });
  });

  it('AC-24(c): rotates preview-journal.jsonl when size > 20 MB or age > 30 days', () => {
    expect(JOURNAL_MAX_BYTES).toBe(20 * 1024 * 1024);
    expect(JOURNAL_MAX_AGE_DAYS).toBe(30);

    const t0 = Date.parse('2026-10-01T00:00:00.000Z');
    appendJournalEntry(home, { todo: 1, from: 'queued', to: 'running', actor: 'queue', reason: 'start', round: 1 }, { now: t0 });

    // Trigger 30-day age rotation
    const t31d = t0 + 31 * 24 * 3600 * 1000;
    const ageRes = appendJournalEntry(
      home,
      { todo: 2, from: 'queued', to: 'running', actor: 'queue', reason: 'new', round: 1 },
      { now: t31d },
    );
    expect(ageRes.rotated).toBe(true);
    const dirFiles = fs.readdirSync(path.dirname(previewJournalPath(home)));
    expect(dirFiles.some((f) => f.startsWith('preview-journal.jsonl.'))).toBe(true);
    expect(readJournalTail(home)).toHaveLength(1);

    // Trigger size rotation (> maxBytes)
    const sizeRes = appendJournalEntry(
      home,
      { todo: 3, from: 'queued', to: 'running', actor: 'queue', reason: 'big', round: 1 },
      { now: t31d + 1000, maxBytes: 10 },
    );
    expect(sizeRes.rotated).toBe(true);
    expect(readJournalTail(home)).toHaveLength(1);
    expect(readJournalTail(home)[0].todo).toBe(3);
  });

  it('AC-25: records startedAt and endedAt across all lifecycle phases for duration calculation', () => {
    const t0 = Date.parse('2026-12-10T00:00:00.000Z');
    const step = (min: number) => new Date(t0 + min * 60_000).toISOString();

    let phases = recordPhaseTransitionTiming(undefined, 'queued', 'queued', step(0));
    phases = recordPhaseTransitionTiming(phases, 'queued', 'running', step(1));
    phases = recordPhaseTransitionTiming(phases, 'running', 'linting', step(3));
    phases = recordPhaseTransitionTiming(phases, 'linting', 'fixing', step(5));
    phases = recordPhaseTransitionTiming(phases, 'fixing', 'building', step(10));
    phases = recordPhaseTransitionTiming(phases, 'building', 'starting', step(30));
    phases = recordPhaseTransitionTiming(phases, 'starting', 'testing', step(32));
    phases = recordPhaseTransitionTiming(phases, 'testing', 'reviewing', step(40));
    phases = recordPhaseTransitionTiming(phases, 'reviewing', 'pr_open', step(48));
    phases = recordPhaseTransitionTiming(phases, 'pr_open', 'ready', step(55));

    const expectedDurationsMin: Record<string, number> = {
      queue: 1,
      lint: 2,
      fix: 5,
      build: 20,
      start: 2,
      test: 8,
      review: 8,
      ci: 7,
    };
    for (const [key, expectedMin] of Object.entries(expectedDurationsMin)) {
      expect(phases[key]?.startedAt).toBeTruthy();
      expect(phases[key]?.endedAt).toBeTruthy();
      const diffMin = (Date.parse(phases[key].endedAt!) - Date.parse(phases[key].startedAt)) / 60_000;
      expect(diffMin).toBe(expectedMin);
    }
  });

  it('GAP-10: enforces independent counter caps and exact reset rules', () => {
    expect(PREVIEW_COUNTER_CAPS).toEqual({ test: 3, lint: 5, ci: 4 });

    const dirtyCounters = { test: 2, lint: 4, ci: 3 };

    // Lint pass resets ONLY lint
    expect(resetCountersOnTransition(dirtyCounters, 'linting', 'building')).toEqual({
      test: 2, lint: 0, ci: 3,
    });

    // Opening the PR resets nothing: no review budget sits between tests and the PR any more
    expect(resetCountersOnTransition(dirtyCounters, 'reviewing', 'pr_open')).toEqual(dirtyCounters);

    // CI pass resets ONLY ci
    expect(resetCountersOnTransition(dirtyCounters, 'pr_open', 'ready')).toEqual({
      test: 2, lint: 4, ci: 0,
    });

    // Test counter does NOT reset on fixing/building/testing/reviewing/pr_open; resets ONLY on manual retry
    expect(resetCountersOnTransition(dirtyCounters, 'testing', 'fixing')).toEqual(dirtyCounters);
    expect(resetCountersOnTransition(dirtyCounters, 'fixing', 'building')).toEqual(dirtyCounters);
    expect(resetCountersOnTransition(dirtyCounters, 'blocked', 'queued')).toEqual({
      test: 0, lint: 0, ci: 0,
    });
    expect(resetCountersOnTransition(dirtyCounters, 'testing', 'fixing', { manualRetry: true })).toEqual({
      test: 0, lint: 0, ci: 0,
    });
  });
});

describe('loadTodosTolerant keeps what the store keeps', () => {
  const todosFile = () => path.join(home, '.config', 'intec', 'todos.yaml');
  const fullItem = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    projects: ['demo-web'],
    agent: 'pi',
    model: null,
    effort: null,
    name: `job-${id}`,
    brief: 'Objective: x',
    after: [],
    state: 'done',
    createdAt: '2026-12-10T00:00:00.000Z',
    worktreePath: `/w/${id}`,
    worktrees: [`/w/${id}`],
    orcaSessionId: null,
    operationId: null,
    branch: `feat/${id}`,
    error: null,
    skill: 'ak-vibe --beta',
    ranSkill: 'ak-cook',
    notified: ['done#0'],
    notifyThread: 'thread-9',
    notifyError: 'chat down',
    notifyAttempts: 2,
    lastNotifyAt: '2026-12-10T01:00:00.000Z',
    warning: 'catalogue chậm',
    legacyReviewer: { pid: 4242, terminals: ['term-rev'], since: '2026-12-10T02:00:00.000Z' },
    followUps: [{ at: '2026-12-10T03:00:00.000Z', text: 'sửa thêm', via: 'terminal' }],
    pendingSend: { at: '2026-12-10T04:00:00.000Z', text: 'chờ slot', reason: 'over-slot' },
    session: { agent: 'pi', worktree: `/w/${id}`, recordedAt: '2026-12-10T00:10:00.000Z', sessionId: 'sess-1' },
    stopEligibleAt: '2026-12-10T05:00:00.000Z',
    priority: 3,
    preview: { ...blankPreviewData(), phase: 'testing' },
    ...extra,
  });

  it('round-trips every field the store parses through a tolerant read and a save', () => {
    fs.writeFileSync(todosFile(), YAML.stringify({
      version: 1,
      maxParallel: 3,
      defaults: { agent: 'pi', model: null, effort: null, skill: 'ak-cook', notifyThread: 'chat-1' },
      timer: { intervalSeconds: 120, window: '08:00-18:00' },
      paused: { projects: ['demo-web'] },
      items: [fullItem(1), fullItem(2, { state: 'running', skill: 'ak-cook --fast' })],
    }));
    const strict = loadTodos(home);
    expect(strict.items[0].skill).toBe('ak-vibe --beta');
    expect(strict.items[0].legacyReviewer).toEqual({ pid: 4242, terminals: ['term-rev'], since: '2026-12-10T02:00:00.000Z' });

    const warnings: string[] = [];
    saveTodos(home, loadTodosTolerant(home, { onWarn: (m) => warnings.push(m) }));
    expect(warnings).toEqual([]);
    expect(loadTodos(home)).toEqual(strict);
  });

  it('keeps the readable fields of an item it can only read tolerantly', () => {
    fs.writeFileSync(todosFile(), YAML.stringify({
      version: 1,
      maxParallel: 2,
      items: [
        fullItem(5, { state: 'future-alien-state' }),
        fullItem(6, { followUps: [{ at: '2026-12-10T03:00:00.000Z', text: 'x', via: 'carrier-pigeon' }] }),
      ],
    }));
    const warnings: string[] = [];
    const queue = loadTodosTolerant(home, { onWarn: (m) => warnings.push(m) });
    const [alien, broken] = queue.items;
    expect(alien.state).toBe('future-alien-state');
    for (const item of [alien, broken]) {
      expect(item.skill).toBe('ak-vibe --beta');
      expect(item.ranSkill).toBe('ak-cook');
      expect(item.notified).toEqual(['done#0']);
      expect(item.notifyThread).toBe('thread-9');
      expect(item.warning).toBe('catalogue chậm');
      expect(item.legacyReviewer).toEqual({ pid: 4242, terminals: ['term-rev'], since: '2026-12-10T02:00:00.000Z' });
      expect(item.session?.sessionId).toBe('sess-1');
    }
    expect(alien.followUps).toHaveLength(1);
    // Only the field that does not parse is dropped, with a warning naming it.
    expect(broken.followUps).toBeUndefined();
    expect(warnings.join('\n')).toMatch(/items\[1\]\.followUps/);
    expect(warnings.join('\n')).toMatch(/future-alien-state/);

    saveTodos(home, queue);
    const saved = YAML.parse(fs.readFileSync(todosFile(), 'utf-8')) as { items: Record<string, unknown>[] };
    expect(saved.items[1]).toMatchObject({ skill: 'ak-vibe --beta', ranSkill: 'ak-cook', notifyThread: 'thread-9', notified: ['done#0'] });
  });

  it('keeps a pinned skill it cannot validate as written, so a save never unpins it', () => {
    fs.writeFileSync(todosFile(), YAML.stringify({
      version: 1,
      maxParallel: 2,
      items: [fullItem(7, { skill: 'ak-cook xoá', followUps: 'not a list' })],
    }));
    const warnings: string[] = [];
    const queue = loadTodosTolerant(home, { onWarn: (m) => warnings.push(m) });
    const [item] = queue.items;
    expect(item.skill).toBe('ak-cook xoá');
    // Every other readable field survives next to the broken ones.
    expect(item.branch).toBe('feat/7');
    expect(item.ranSkill).toBe('ak-cook');
    expect(item.notified).toEqual(['done#0']);
    expect(item.followUps).toBeUndefined();
    expect(warnings.join('\n')).toMatch(/items\[0\]\.skill/);
    expect(warnings.join('\n')).toMatch(/items\[0\]\.followUps/);

    saveTodos(home, queue);
    const saved = YAML.parse(fs.readFileSync(todosFile(), 'utf-8')) as { items: Record<string, unknown>[] };
    expect(saved.items[0].skill).toBe('ak-cook xoá');
    // The strict reader still refuses it, so dispatch reports the bad skill instead of running it.
    expect(() => loadTodos(home)).toThrow(/items\[0\]\.skill/);
  });
});
