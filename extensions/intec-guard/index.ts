import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * intec-guard: keeps a pi session inside the worktrees of its intec todo and requires
 * an end-of-run report.
 *
 * Outside a worktree that belongs to a running todo it is a no-op: it never blocks work
 * that intec did not dispatch, and a missing state directory never breaks a turn.
 */

type Handler = (event: any, ctx: any) => unknown;
interface PiLike {
  on(event: string, handler: Handler): void;
  registerTool(definition: Record<string, unknown>): void;
  setModel?: (model: unknown) => Promise<boolean>;
  setThinkingLevel?: (level: string) => void;
}

export interface WorkspaceRoots {
  worktreePath: string | null;
  worktrees: string[];
}

export interface GuardRun {
  version?: number;
  todoId: number;
  /** `reviewer` records live in their own file and never merge with the worker's. */
  role?: 'worker' | 'reviewer';
  attempt?: number | null;
  phase?: string;
  model?: string | null;
  effort?: string | null;
  configuredModel?: string | null;
  configuredEffort?: string | null;
  sessionId?: string | null;
  nonce?: string | null;
  terminalHandle?: string | null;
  workspace?: WorkspaceRoots;
  report?: { status?: string } | null;
  reportMissing?: boolean;
  violations?: unknown[];
  updatedAt?: string;
  [key: string]: unknown;
}

export const MAX_REMINDERS = 2;
export const NEGATIVE_CACHE_MS = 5000;
/** How long a "no reviewer marker yet" answer is trusted before the branch is read again. */
export const MARKER_REREAD_MS = 2000;
/** Tools whose `path`-like argument must stay inside the worktree. */
export const PATH_TOOLS: Record<string, string> = {
  write: 'path',
  edit: 'path',
  patch: 'path',
  multi_edit: 'path',
};

export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.INTEC_HOME && env.INTEC_HOME.trim() ? env.INTEC_HOME.trim() : os.homedir();
}

export function runsDir(home: string): string {
  return path.join(home, '.local', 'state', 'intec', 'runs');
}

/** realpath when the path exists, resolved otherwise, so a symlinked cwd still matches. */
export function realPath(target: string, cwd?: string): string {
  const resolved = path.resolve(cwd ?? process.cwd(), target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(realPath(parent), path.basename(resolved));
  }
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function allowedRoots(workspace: WorkspaceRoots | undefined): string[] {
  if (!workspace) return [];
  const raw = [workspace.worktreePath, ...(Array.isArray(workspace.worktrees) ? workspace.worktrees : [])];
  return raw.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => realPath(p));
}

export interface PathVerdict {
  allowed: boolean;
  resolved: string;
  root?: string;
  reason?: string;
}

/** A write path must resolve inside one of the todo worktrees, symlinks included. */
export function checkWritePath(workspace: WorkspaceRoots | undefined, target: string, cwd: string): PathVerdict {
  const roots = allowedRoots(workspace);
  const resolved = realPath(target, cwd);
  if (roots.length === 0) return { allowed: false, resolved, reason: 'no worktree is recorded for this todo' };
  for (const root of roots) {
    if (isInside(root, resolved)) return { allowed: true, resolved, root };
  }
  return {
    allowed: false,
    resolved,
    reason: `resolves outside the todo worktree (${roots.join(', ')})`,
  };
}

const REDIRECT = /(?:^|[\s;&|(])(?:[0-9]?|&)>>?\s*([^\s;&|)>]+)/g;
const TEE = /\btee\b((?:\s+-{1,2}[^\s]+)*)\s+([^\s;&|]+)/g;
const COPY_MOVE = /\b(?:cp|mv)\b([^;&|]*)/g;
const REMOVE = /\brm\b([^;&|]*)/g;

function isFlag(token: string): boolean {
  return token.startsWith('-');
}

function absoluteTargets(tokens: string[]): string[] {
  return tokens
    .filter((t) => t && !isFlag(t))
    .filter((t) => path.isAbsolute(t) || t === '~' || t.startsWith('~/'))
    .map((t) => (t === '~' || t.startsWith('~/') ? path.join(os.homedir(), t.slice(1)) : t));
}

/**
 * Best-effort detection of explicit absolute write targets in a shell command:
 * redirections, `tee`, and the destination of `cp`/`mv` plus every `rm` operand.
 * Relative paths are left alone because the shell already runs inside the worktree.
 */
export function bashWriteTargets(command: string): { path: string; reason: string }[] {
  const found: { path: string; reason: string }[] = [];
  const push = (p: string, reason: string): void => {
    if (p === '/dev/null' || p.startsWith('/dev/fd/') || p.startsWith('/proc/')) return;
    if (!found.some((f) => f.path === p)) found.push({ path: p, reason });
  };
  for (const m of command.matchAll(REDIRECT)) {
    for (const p of absoluteTargets([m[1]])) push(p, 'shell redirection');
  }
  for (const m of command.matchAll(TEE)) {
    for (const p of absoluteTargets([m[2]])) push(p, 'tee');
  }
  for (const m of command.matchAll(COPY_MOVE)) {
    const operands = m[1].split(/\s+/).filter(Boolean);
    const last = operands.at(-1);
    if (last) for (const p of absoluteTargets([last])) push(p, 'cp/mv destination');
  }
  for (const m of command.matchAll(REMOVE)) {
    for (const p of absoluteTargets(m[1].split(/\s+/).filter(Boolean))) push(p, 'rm');
  }
  return found;
}

export interface BashVerdict {
  allowed: boolean;
  violations: { path: string; reason: string }[];
}

export function checkBash(workspace: WorkspaceRoots | undefined, command: string, cwd: string): BashVerdict {
  const roots = allowedRoots(workspace);
  if (roots.length === 0) return { allowed: true, violations: [] };
  const violations = bashWriteTargets(command).filter((t) => {
    const resolved = realPath(t.path, cwd);
    return !roots.some((root) => isInside(root, resolved));
  });
  return { allowed: violations.length === 0, violations };
}

/** One parsed record from `runs/`, with the file it came from. */
export interface RunCandidate {
  file: string;
  run: GuardRun;
}

/** How the caller says which session it is; without it, only one unambiguous record is used. */
export interface RunHint {
  sessionId?: string | null;
  role?: 'worker' | 'reviewer' | null;
  todoId?: number | null;
  attempt?: number | null;
}

/** Every readable record under `runs/`, sorted by file name so two runs never depend on order. */
export function readRuns(home: string): RunCandidate[] {
  const dir = runsDir(home);
  if (!fs.existsSync(dir)) return [];
  const out: RunCandidate[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const run = JSON.parse(fs.readFileSync(file, 'utf-8')) as GuardRun;
      if (!run || typeof run.todoId !== 'number' || !run.workspace) continue;
      out.push({ file, run });
    } catch {
      // A half-written record is skipped; the status extension rewrites it on the next tick.
    }
  }
  return out;
}

/**
 * The record that owns this session, never guessed from `readdir` order:
 * an exact session id wins, then the role the prompt marker named, then the single unbound
 * reviewer claim, then the single worker. Two candidates of the same kind are ambiguous and the
 * guard stays inert instead of picking one. `null` also covers "no record at all".
 */
export function loadRunForCwd(home: string, cwd: string, hint: RunHint = {}): RunCandidate | null {
  const here = realPath(cwd);
  const candidates = readRuns(home).filter(({ run }) =>
    allowedRoots(run.workspace).some((root) => isInside(root, here)));
  if (candidates.length === 0) return null;

  const matchedSession = hint.sessionId
    ? candidates.filter(({ run }) => run.sessionId === hint.sessionId)
    : [];
  if (matchedSession.length === 1) return matchedSession[0];
  if (matchedSession.length > 1) return null;

  const byTodo = hint.todoId === undefined || hint.todoId === null
    ? candidates
    : candidates.filter(({ run }) => run.todoId === hint.todoId);

  if (hint.role === 'reviewer') {
    const reviewers = byTodo.filter(({ run }) => run.role === 'reviewer');
    const exactAttempt = hint.attempt === undefined || hint.attempt === null
      ? reviewers
      : reviewers.filter(({ run }) => run.attempt === hint.attempt);
    const pool = exactAttempt.length ? exactAttempt : reviewers;
    return pool.length === 1 ? pool[0] : null;
  }

  if (hint.role === 'worker') {
    const workers = byTodo.filter(({ run }) => run.role !== 'reviewer');
    return workers.length === 1 ? workers[0] : null;
  }

  // An unknown session beside a reviewer record cannot be trusted as the worker: the reviewer's
  // marker may not have reached the branch yet, so falling back would enforce the worker model.
  if (hint.sessionId && byTodo.some(({ run }) => run.role === 'reviewer')) return null;
  // No reviewer in this workspace: a single worker record is unambiguous (legacy behaviour).
  const workers = byTodo.filter(({ run }) => run.role !== 'reviewer');
  return workers.length === 1 ? workers[0] : null;
}

/** True when some runs record claims this cwd, so a miss means "unknown role", not "outside a todo". */
export function cwdBelongsToARun(home: string, cwd: string): boolean {
  const here = realPath(cwd);
  return readRuns(home).some(({ run }) =>
    allowedRoots(run.workspace).some((root) => isInside(root, here)));
}

/** `[intec role=reviewer todo=<id> attempt=<n>]` in the prompt is the reviewer's own declaration. */
export function reviewerMarker(text: string): { todoId: number; attempt: number | null } | null {
  const match = /\[intec role=reviewer todo=(\d+)(?: attempt=(\d+))?\]/.exec(text);
  if (!match) return null;
  const attempt = match[2] === undefined ? null : Number(match[2]);
  return { todoId: Number(match[1]), attempt: Number.isInteger(attempt) ? attempt : null };
}

/** Commands a read-only reviewer may not run, whatever their arguments look like. */
const READONLY_BASH_DENY: readonly RegExp[] = [
  /(^|[\s;&|(])(?:git\s+(?:commit|push|checkout|switch|reset|merge|rebase|stash|clean|apply|am|cherry-pick|tag|remote))\b/,
  /(^|[\s;&|(])(?:rm|rmdir|unlink|mv|cp|tee|touch|mkdir|ln|chmod|chown|truncate|dd|install)\b/,
  /(^|[\s;&|(])(?:sed\s+-i|perl\s+-i)/,
  /(^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|remove|ci|exec)\b/,
  /(^|[\s;&|(])(?:pip|pip3|uv|poetry)\s+(?:install|add|sync)\b/,
  /(^|[\s;&|(])(?:>|>>)\s*[^&\s]/, // any shell redirection, including `2>file`
];

/** The reason a reviewer may not run this command, or null when it only reads. */
export function readonlyBashViolation(command: string): string | null {
  for (const pattern of READONLY_BASH_DENY) {
    const match = pattern.exec(command);
    if (match) return `reviewer is read-only: "${match[0].trim()}" writes or mutates state`;
  }
  return null;
}

/** Applies a patch to the runs file atomically, preserving every other field. */
export function patchRun(file: string, patch: Partial<GuardRun>): GuardRun | null {
  try {
    const run = JSON.parse(fs.readFileSync(file, 'utf-8')) as GuardRun;
    const next = { ...run, ...patch, updatedAt: new Date().toISOString() };
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    fs.renameSync(tmp, file);
    return next;
  } catch {
    return null;
  }
}

export function addViolation(file: string, violation: { tool: string; path: string; reason: string }): void {
  let existing: unknown[] = [];
  try {
    const run = JSON.parse(fs.readFileSync(file, 'utf-8')) as GuardRun;
    if (Array.isArray(run.violations)) existing = run.violations;
  } catch {
    return;
  }
  const entry = { at: new Date().toISOString(), ...violation };
  const next = [...existing, entry].slice(-50);
  patchRun(file, { violations: next });
}

export function reportSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'summary', 'doneMeans'],
    properties: {
      status: { type: 'string', enum: ['done', 'failed'], description: 'done when every done-means item is true' },
      summary: { type: 'string', description: 'what changed, in a few sentences' },
      doneMeans: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['item', 'ok'],
          properties: {
            item: { type: 'string' },
            ok: { type: 'boolean' },
          },
        },
      },
    },
  };
}

export function activeModelLabel(model: unknown): string | null {
  if (!model || typeof model !== 'object') return null;
  const provider = (model as { provider?: unknown }).provider;
  const id = (model as { id?: unknown }).id;
  return typeof provider === 'string' && typeof id === 'string' && provider && id ? `${provider}/${id}` : null;
}

/** A blank string is "unset", not an expected value; the record may carry either shape. */
function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The model this record is meant to run: the configured one, else the last actual one. */
export function expectedModelOf(run: GuardRun): string | null {
  // An explicit `configuredModel: null` means "nothing configured" and must block; only a record
  // that predates the field falls back to the model it actually ran with.
  if (run.configuredModel !== undefined) return nonEmpty(run.configuredModel);
  return nonEmpty(run.model);
}

/** The effort this record is meant to run; empty means "whatever pi has". */
export function expectedEffortOf(run: GuardRun): string | null {
  if (run.configuredEffort !== undefined) return nonEmpty(run.configuredEffort);
  return nonEmpty(run.effort);
}

/** A model refresh can hang on a slow provider; the guard must never wait on it forever. */
export const MODEL_REFRESH_TIMEOUT_MS = 5000;

export interface ModelEnforceResult {
  ok: boolean;
  actual: string | null;
  reason?: string;
}

/**
 * Ensures the running pi session actually uses the todo's configured model instead of
 * silently falling back to pi's own defaultModel/defaultThinkingLevel.
 */
export async function enforceModel(
  pi: PiLike,
  ctx: any,
  expectedModel: string | null,
  expectedEffort: string | null,
): Promise<ModelEnforceResult> {
  const actual = activeModelLabel(ctx?.model);
  if (!expectedModel) {
    return { ok: false, actual, reason: 'no model configured for this todo; refusing to run agent' };
  }
  if (actual === expectedModel) {
    if (expectedEffort && typeof pi.setThinkingLevel === 'function' && ctx?.thinkingLevel !== expectedEffort) {
      pi.setThinkingLevel(expectedEffort);
    }
    return { ok: true, actual };
  }
  if (typeof pi.setModel === 'function' && ctx?.modelRegistry) {
    const findModel = () => {
      const available = typeof ctx.modelRegistry.getAvailable === 'function' ? ctx.modelRegistry.getAvailable() : [];
      return Array.isArray(available)
        ? available.find((c: any) => typeof c?.provider === 'string' && typeof c?.id === 'string' && `${c.provider}/${c.id}` === expectedModel)
        : undefined;
    };
    let candidate = findModel();
    if (!candidate && typeof ctx.modelRegistry.awaitBackgroundRefresh === 'function') {
      await Promise.race([
        Promise.resolve(ctx.modelRegistry.awaitBackgroundRefresh()).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, MODEL_REFRESH_TIMEOUT_MS)),
      ]);
      candidate = findModel();
    }
    if (!candidate) {
      return {
        ok: false,
        actual,
        reason: `configured model "${expectedModel}" is unavailable in pi (active: "${actual ?? 'unknown'}")`,
      };
    }
    const switched = await pi.setModel(candidate);
    if (!switched) {
      return {
        ok: false,
        actual,
        reason: `cannot switch to configured model "${expectedModel}" (active: "${actual ?? 'unknown'}")`,
      };
    }
    if (expectedEffort && typeof pi.setThinkingLevel === 'function') {
      pi.setThinkingLevel(expectedEffort);
    }
    return { ok: true, actual: expectedModel };
  }
  if (actual !== null && actual !== expectedModel) {
    return {
      ok: false,
      actual,
      reason: `active model "${actual}" does not match configured model "${expectedModel}"`,
    };
  }
  if (ctx?.modelRegistry && actual === null) {
    return {
      ok: false,
      actual,
      reason: `active model is unknown and cannot be verified against "${expectedModel}"`,
    };
  }
  return { ok: true, actual };
}

export default function intecGuard(pi: PiLike): void {
  let home = stateHome();
  let cached: RunCandidate | null = null;
  let negativeUntil = 0;
  let negativeMtime = -1;
  let reminders = 0;
  let modelBlockReason: string | null = null;
  // The reviewer's own prompt names its todo and attempt; reading it beats guessing from records.
  let marker: { todoId: number; attempt: number | null } | null = null;
  let markerSession: string | null | undefined;
  let markerReadAt = 0;
  let unknownRoleLogged: string | null = null;

  function sessionIdOf(ctx: any): string | null {
    const id = typeof ctx?.sessionManager?.getSessionId === 'function' ? ctx.sessionManager.getSessionId() : null;
    return typeof id === 'string' && id ? id : null;
  }

  function roleMarker(ctx: any, fresh = false): { todoId: number; attempt: number | null } | null {
    const sessionId = sessionIdOf(ctx);
    if (markerSession !== sessionId) {
      markerSession = sessionId;
      marker = null;
      markerReadAt = 0;
    }
    // A found marker never disappears; a miss is not final, because the prompt that carries it
    // may arrive after `session_start`. Re-read at most once per turn or every couple of seconds.
    if (marker) return marker;
    const nowMs = Date.now();
    if (!fresh && nowMs - markerReadAt < MARKER_REREAD_MS) return marker;
    markerReadAt = nowMs;
    marker = null;
    try {
      const entries = typeof ctx?.sessionManager?.getBranch === 'function' ? ctx.sessionManager.getBranch() : null;
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          const found = reviewerMarker(JSON.stringify(entry));
          if (found) {
            marker = found;
            break;
          }
        }
      }
    } catch {
      marker = null;
    }
    return marker;
  }

  function runsMtime(dir: string): number {
    try {
      return fs.statSync(dir).mtimeMs;
    } catch {
      return -1;
    }
  }

  /**
   * The record this session works for, or null. A null answer is cached for a few seconds, but a
   * change to `runs/` (a record that appeared after `session_start`) forces a fresh scan.
   */
  function current(cwd: string, fresh = false, ctx?: any): RunCandidate | null {
    const activeHome = stateHome();
    if (activeHome !== home) {
      // Another INTEC_HOME must never inherit this home's cache or negative window.
      home = activeHome;
      cached = null;
      negativeUntil = 0;
      negativeMtime = -1;
      markerSession = undefined;
      marker = null;
      markerReadAt = 0;
      unknownRoleLogged = null;
    }
    const sessionId = ctx ? sessionIdOf(ctx) : null;
    if (cached && fs.existsSync(cached.file)) {
      const reread = JSON.parse(fs.readFileSync(cached.file, 'utf-8')) as GuardRun;
      // A cached record bound to another session was a guess made before the role was known.
      if (!sessionId || !reread.sessionId || reread.sessionId === sessionId) {
        cached = { file: cached.file, run: reread };
        return cached;
      }
      cached = null;
    }
    const now = Date.now();
    const dir = runsDir(home);
    const mtime = runsMtime(dir);
    if (!fresh && now < negativeUntil && mtime === negativeMtime) return null;
    const markerFor = ctx ? roleMarker(ctx, fresh) : null;
    cached = loadRunForCwd(home, cwd, {
      sessionId,
      role: markerFor ? 'reviewer' : null,
      todoId: markerFor?.todoId ?? null,
      attempt: markerFor?.attempt ?? null,
    });
    if (!cached) {
      negativeUntil = now + NEGATIVE_CACHE_MS;
      negativeMtime = mtime;
      // Say it once per session: a record exists here, but this session cannot be matched to it.
      if (ctx && unknownRoleLogged !== sessionId && cwdBelongsToARun(home, cwd)) {
        unknownRoleLogged = sessionId;
        process.stderr.write(`intec-guard: session ${sessionId ?? '(no id)'} không khớp record nào trong ${dir} — no-op\n`);
      }
      return null;
    }
    negativeUntil = 0;
    // Bind the session id once, so a later tick identifies this role even without the marker.
    if (sessionId && !cached.run.sessionId) {
      const patched = patchRun(cached.file, { sessionId });
      if (patched) cached = { file: cached.file, run: patched };
    }
    return cached;
  }

  function block(tool: string, file: string, reason: string, target: string): { block: true; reason: string } {
    addViolation(file, { tool, path: target, reason });
    return { block: true, reason: `intec-guard: blocking ${tool} — ${reason}` };
  }

  let enforcingModel = false;

  async function verifyModel(ctx: any): Promise<void> {
    if (enforcingModel) return;
    const cwd = String(ctx?.cwd ?? process.cwd());
    const found = current(cwd, true, ctx);
    if (!found) {
      modelBlockReason = null;
      return;
    }
    enforcingModel = true;
    try {
      const verdict = await enforceModel(pi, ctx, expectedModelOf(found.run), expectedEffortOf(found.run));
      if (verdict.ok === false) {
        const reason = verdict.reason ?? 'model enforcement failed';
        modelBlockReason = reason;
        addViolation(found.file, { tool: 'model-guard', path: cwd, reason });
        // A reviewer never owns the worker's phase; it only records the violation in its own file.
        if (found.run.role !== 'reviewer') patchRun(found.file, { phase: 'failed' });
        return;
      }
      modelBlockReason = null;
    } finally {
      enforcingModel = false;
    }
  }

  pi.on('session_start', async (_event: any, ctx: any) => {
    await verifyModel(ctx);
  });

  pi.on('before_agent_start', async (_event: any, ctx: any) => {
    await verifyModel(ctx);
  });

  pi.on('turn_start', async (_event: any, ctx: any) => {
    await verifyModel(ctx);
  });

  pi.on('model_select', async (_event: any, ctx: any) => {
    await verifyModel(ctx);
  });

  pi.on('tool_call', async (event: any, ctx: any) => {
    const cwd = String(ctx?.cwd ?? process.cwd());
    const found = current(cwd, false, ctx);
    if (!found) return;
    const name = String(event?.toolName ?? '');
    const reviewer = found.run.role === 'reviewer';
    const expectedModel = expectedModelOf(found.run);
    let actualModel = activeModelLabel(ctx?.model);
    if (name !== 'intec_report') {
      if (!expectedModel) {
        return block('model-guard', found.file, 'no model configured for this todo; refusing to run agent', cwd);
      }
      if (modelBlockReason) {
        return block('model-guard', found.file, modelBlockReason, cwd);
      }
      if (actualModel !== null && actualModel !== expectedModel) {
        // A run file created after `before_agent_start` (or a mid-turn extension switch) can
        // leave the session drifted before `verifyModel` ever ran for this record; restore once.
        if (typeof pi.setModel === 'function' && ctx?.modelRegistry) {
          await verifyModel(ctx);
          if (modelBlockReason) {
            return block('model-guard', found.file, modelBlockReason, cwd);
          }
          actualModel = activeModelLabel(ctx?.model);
        }
        if (actualModel !== null && actualModel !== expectedModel) {
          return block(
            'model-guard',
            found.file,
            `active model "${actualModel}" does not match configured model "${expectedModel}"`,
            cwd,
          );
        }
      }
    }
    const key = PATH_TOOLS[name];
    if (reviewer) {
      // The reviewer shares the worktree but may only read: every write tool is refused.
      if (key) {
        const raw = event?.input?.[key] ?? event?.input?.file_path ?? event?.input?.filePath;
        return block(name, found.file, 'reviewer is read-only and may not modify files', String(raw ?? cwd));
      }
      if (name === 'bash') {
        const command = event?.input?.command;
        if (typeof command !== 'string') return;
        const why = readonlyBashViolation(command);
        if (why) return block('bash', found.file, why, cwd);
      }
      return;
    }
    if (key) {
      const input = event?.input ?? {};
      const raw = input[key] ?? input.file_path ?? input.filePath;
      if (typeof raw === 'string' && raw.trim()) {
        const verdict = checkWritePath(found.run.workspace, raw, cwd);
        if (!verdict.allowed) {
          return block(name, found.file, `${raw} ${verdict.reason ?? ''}`.trim(), verdict.resolved);
        }
      }
      return;
    }
    if (name === 'bash') {
      const command = event?.input?.command;
      if (typeof command !== 'string') return;
      const verdict = checkBash(found.run.workspace, command, cwd);
      if (!verdict.allowed) {
        const first = verdict.violations[0];
        return block('bash', found.file, `${first.reason} writes ${first.path} outside the worktree`, first.path);
      }
    }
  });

  pi.on('agent_before_settle', (event: any, ctx: any) => {
    const found = current(String(ctx?.cwd ?? process.cwd()), false, ctx);
    if (!found) return;
    // A reviewer answers with mail, not with intec_report, and never touches the worker's phase.
    if (found.run.role === 'reviewer') return;
    if (found.run.report || found.run.reportMissing) return;
    if (reminders >= MAX_REMINDERS) {
      patchRun(found.file, { reportMissing: true, phase: 'unreported' });
      return;
    }
    reminders++;
    const content = [
      'intec-guard: this run has no end-of-run report yet.',
      'Call the `intec_report` tool before finishing: status (done|failed), a short summary,',
      'and doneMeans as [{ item, ok }] copied from the brief so the dashboard can show progress.',
    ].join(' ');
    return {
      entries: [
        ...(Array.isArray(event?.entries) ? event.entries : []),
        { type: 'custom_message', customType: 'intec-report-reminder', content, display: false },
      ],
      continue: true,
    };
  });

  pi.registerTool({
    name: 'intec_report',
    label: 'Intec Report',
    description: 'Report the end-of-run result of this intec todo: done|failed, a summary, and doneMeans [{ item, ok }].',
    parameters: reportSchema(),
    async execute(_id: string, params: any, _signal: unknown, _onUpdate: unknown, ctx: any) {
      const found = current(String(ctx?.cwd ?? process.cwd()), false, ctx);
      if (!found) {
        return {
          content: [{ type: 'text', text: 'no running intec todo matches this workspace; the report was not published' }],
          details: {},
        };
      }
      const status = params?.status === 'failed' ? 'failed' : 'done';
      const doneMeans = Array.isArray(params?.doneMeans)
        ? params.doneMeans.map((entry: any) => ({ item: String(entry?.item ?? ''), ok: entry?.ok === true }))
        : [];
      const report = {
        status,
        summary: typeof params?.summary === 'string' ? params.summary : '',
        doneMeans,
        reportedAt: new Date().toISOString(),
      };
      patchRun(found.file, { report, reportMissing: false, phase: status, });
      const unmet = doneMeans.filter((entry: { ok: boolean }) => !entry.ok).length;
      return {
        content: [{
          type: 'text',
          text: `reported ${status} for todo #${found.run.todoId}: ${doneMeans.length} done-means item(s), ${unmet} unmet`,
        }],
        details: { todoId: found.run.todoId, report },
      };
    },
  });
}