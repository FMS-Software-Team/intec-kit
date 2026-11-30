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
  phase?: string;
  model?: string | null;
  effort?: string | null;
  configuredModel?: string | null;
  configuredEffort?: string | null;
  workspace?: WorkspaceRoots;
  report?: { status?: string } | null;
  reportMissing?: boolean;
  violations?: unknown[];
  updatedAt?: string;
  [key: string]: unknown;
}

export const MAX_REMINDERS = 2;
export const NEGATIVE_CACHE_MS = 5000;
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

/** The runs file whose workspace contains `cwd`, so the guard only acts inside its todo. */
export function loadRunForCwd(home: string, cwd: string): { file: string; run: GuardRun } | null {
  const dir = runsDir(home);
  if (!fs.existsSync(dir)) return null;
  const here = realPath(cwd);
  let best: { file: string; run: GuardRun; depth: number } | null = null;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let run: GuardRun;
    try {
      run = JSON.parse(fs.readFileSync(file, 'utf-8')) as GuardRun;
    } catch {
      continue;
    }
    if (!run || typeof run.todoId !== 'number' || !run.workspace) continue;
    for (const root of allowedRoots(run.workspace)) {
      if (!isInside(root, here)) continue;
      if (!best || root.length > best.depth) best = { file, run, depth: root.length };
    }
  }
  return best ? { file: best.file, run: best.run } : null;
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
      await ctx.modelRegistry.awaitBackgroundRefresh();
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
  let cached: { file: string; run: GuardRun } | null = null;
  let negativeUntil = 0;
  let reminders = 0;
  let modelBlockReason: string | null = null;

  function current(cwd: string, fresh = false): { file: string; run: GuardRun } | null {
    const now = Date.now();
    if (cached && fs.existsSync(cached.file)) {
      cached = { file: cached.file, run: JSON.parse(fs.readFileSync(cached.file, 'utf-8')) as GuardRun };
      return cached;
    }
    if (!fresh && now < negativeUntil) return null;
    if (fresh) negativeUntil = 0;
    home = stateHome();
    cached = loadRunForCwd(home, cwd);
    if (!cached) negativeUntil = now + NEGATIVE_CACHE_MS;
    return cached;
  }

  function block(tool: string, file: string, reason: string, target: string): { block: true; reason: string } {
    addViolation(file, { tool, path: target, reason });
    return { block: true, reason: `intec-guard: blocking ${tool} — ${reason}` };
  }

  async function verifyModel(ctx: any): Promise<void> {
    const cwd = String(ctx?.cwd ?? process.cwd());
    const found = current(cwd, true);
    if (!found) {
      modelBlockReason = null;
      return;
    }
    const expectedModel = found.run.configuredModel !== undefined ? found.run.configuredModel : (found.run.model ?? null);
    const expectedEffort = found.run.configuredEffort !== undefined ? found.run.configuredEffort : (found.run.effort ?? null);
    const verdict = await enforceModel(pi, ctx, expectedModel, expectedEffort);
    if (!verdict.ok) {
      const reason = verdict.reason ?? 'model enforcement failed';
      modelBlockReason = reason;
      addViolation(found.file, { tool: 'model-guard', path: cwd, reason });
      patchRun(found.file, { phase: 'failed' });
    } else {
      modelBlockReason = null;
    }
  }

  pi.on('session_start', async (_event: any, ctx: any) => {
    await verifyModel(ctx);
  });

  pi.on('before_agent_start', async (_event: any, ctx: any) => {
    await verifyModel(ctx);
  });

  pi.on('tool_call', (event: any, ctx: any) => {
    const cwd = String(ctx?.cwd ?? process.cwd());
    const found = current(cwd);
    if (!found) return;
    const name = String(event?.toolName ?? '');
    const expectedModel = found.run.configuredModel !== undefined ? found.run.configuredModel : (found.run.model ?? null);
    const actualModel = activeModelLabel(ctx?.model);
    if (name !== 'intec_report') {
      if (!expectedModel) {
        return block('model-guard', found.file, 'no model configured for this todo; refusing to run agent', cwd);
      }
      if (modelBlockReason) {
        return block('model-guard', found.file, modelBlockReason, cwd);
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
    const key = PATH_TOOLS[name];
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
    const found = current(String(ctx?.cwd ?? process.cwd()));
    if (!found) return;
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
      const found = current(String(ctx?.cwd ?? process.cwd()));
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