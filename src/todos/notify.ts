import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadEvidenceBundle, renderEvidenceBundleNotifyLines } from "../evidence-bundle.js";
import { previewLogPath, readTailLogLines, redactSecrets } from "../preview-redact.js";
import { findOnPath } from "../projects.js";
import {
  CI_MAX_FIX_ROUNDS, CI_MAX_PR_REQUESTS, NOTIFY_PROMPT_MAX_CHARS, PR_OPENING_SKILLS, type NotifyResult, type RunOptions,
  type TodoItem, type TodoQueue, type TodoState,
} from "./types.js";
import {
  errorText, loadTodos, normalizeOptional, notifyPromptTemplate, 
  resolveNotifyMaxAttempts, saveTodos, shortHash,
  shorten, withLockRetry,
} from "./store.js";
import { skillNameOf } from "./skill-spec.js";

export const NOTIFY_TIMEOUT_MS = 60_000;
/** `openmausbot send --send-id` accepts 16-80 of these letters, digits, `-` and `_`. */
export const SEND_ID_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;
const SEND_ID_PREFIX = 'intec-todo-';
const SEND_ID_MAX = 80;
const SEND_ID_JOIN = '_';
const SEND_ID_HASH_CHARS = 16;
const NOTIFY_ERROR_MAX = 200;
const NOTIFY_QUESTION_MAX = 500;
/** Ends that mean the work did not succeed; a person has to look at them. */
const NOTIFY_FAILED_STATES: readonly TodoState[] = ['failed', 'cancelled', 'blocked'];

/** One reportable change, rendered but not yet sent. */
export interface TodoNotification {
  item: TodoItem;
  thread: string;
  /** Stable event key, so a later pass never reports the same change again. */
  key: string;
  line: string;
}


type NotifyKind = 'done' | 'failed' | 'ask' | 'preview-building' | 'code-done' | 'ci-red' | 'ci-blocked' | 'ci-none';

/** `abc1234`: the short sha a CI message names, `-` until a provider reports one. */
export function sha7Of(item: TodoItem): string {
  return item.ci?.sha ? item.ci.sha.slice(0, 7) : '-';
}

/** `[PR #12](url)` on GitHub, `[MR !12](url)` on GitLab — always a link, never a bare number. */
export function prRef(item: TodoItem): string {
  if (!item.pr) return '';
  return item.pr.provider === 'gitlab' ? `[MR !${item.pr.number}](${item.pr.url})` : `[PR #${item.pr.number}](${item.pr.url})`;
}

/** Where this todo reports: its own thread, else the queue default (resolved per pass). */
export function notifyThreadOf(item: TodoItem, queue: Pick<TodoQueue, 'defaults'>): string | null {
  return normalizeOptional(item.notifyThread) ?? normalizeOptional(queue.defaults?.notifyThread);
}

/** The `done` event key of the current follow-up round; CI and the queue share it, so one lands. */
export function doneEventKey(item: TodoItem): string {
  return `done#${item.followUps?.length ?? 0}`;
}

function eventKey(item: TodoItem, kind: NotifyKind, question: string | null): string {
  if (kind === 'preview-building') return `preview-building#r${item.preview?.round ?? 0}`;
  const round = item.followUps?.length ?? 0;
  if (kind === 'code-done') return `code-done#${round}`;
  // The CI keys carry the sha: one report per commit, even when a pass runs twice.
  if (kind === 'ci-red') return `ci-red#${sha7Of(item)}`;
  if (kind === 'ci-blocked') return `ci-blocked#${sha7Of(item)}`;
  if (kind === 'ci-none') return `ci-none#${shortHash(item.ci?.reason ?? 'unknown', 6)}`;
  return kind === 'ask' ? `ask#${round}:${shortHash(question ?? '')}` : `${kind}#${round}`;
}

function safePreviewUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return redactSecrets(raw);
  }
}

export function previewBuildStartLine(item: TodoItem): string {
  const round = Math.max(1, (item.preview?.round ?? 0) + 1);
  const max = item.preview?.maxRounds ?? 3;
  return `#${item.id} đang build preview vòng ${round}/${max} (dự kiến ≈20–30 phút) · ${item.projects.join(',')}`;
}

export function previewBuildFailLine(
  item: TodoItem,
  opts: { exitCode?: number | null; logLines?: readonly string[]; home?: string } = {},
): string {
  const exitPart = opts.exitCode !== undefined && opts.exitCode !== null ? ` (exit ${opts.exitCode})` : '';
  const msg = redactSecrets(item.preview?.blockedMessage ?? item.error ?? 'build failed');
  let tail = opts.logLines ? opts.logLines.slice(-100).map((l) => redactSecrets(l)) : [];
  if (tail.length === 0 && opts.home && item.preview) {
    tail = readTailLogLines(previewLogPath(opts.home, item.id, Math.max(1, item.preview.round || 1)), 100);
  }
  const head = `#${item.id} ${item.state}${exitPart}: ${shorten(msg, NOTIFY_ERROR_MAX)}`;
  return tail.length > 0 ? `${head}\n${tail.join('\n')}` : head;
}

/**
 * The worker ran a skill that opens its own PR, so the master bot reads the per-todo line and does
 * not open a second one. It sits on the event line, not in the shared footer, because one message
 * can carry several todos that ran different skills. A todo without `ranSkill` predates skills.
 */
function workerOpenedPr(item: TodoItem): boolean {
  return Boolean(item.ranSkill) && PR_OPENING_SKILLS.includes(skillNameOf(item.ranSkill ?? ''));
}

export function doneLine(item: TodoItem): string {
  const opened = workerOpenedPr(item) ? ' · worker đã mở PR (không tạo PR mới)' : '';
  const branch = item.branch ? ` · branch ${item.branch}` : '';
  const worktree = item.worktreePath ? ` · worktree ${item.worktreePath}` : '';
  const preview = item.preview ? safePreviewUrl(item.preview.previewUrl) : null;
  const pr = item.preview?.prUrl ? ` · PR ${item.preview.prUrl}` : '';
  // The CI conclusion is only ever named when it was read as green; a red one reports itself.
  const ci = item.pr && (item.ci?.state === 'green' || item.ci?.merged)
    ? ` · CI xanh · ${prRef(item)} · sha ${sha7Of(item)}`
    : '';
  return `#${item.id} done${opened} · ${item.projects.join(',')}${branch}${worktree}${pr}${ci}${preview ? ` · preview ${preview}` : ''}`;
}

/** The worker finished while the CI conclusion is still unknown: the bot still gets to act. */
export function codeDoneLine(item: TodoItem): string {
  if (!item.pr) {
    const asked = item.prRequests ? ` (đã yêu cầu ${item.prRequests}/${CI_MAX_PR_REQUESTS})` : '';
    const branch = item.branch ? ` · branch ${item.branch}` : '';
    return `#${item.id} code-done · ${item.projects.join(',')}${branch} · chưa có PR${asked} · đang yêu cầu worker mở PR`;
  }
  return `#${item.id} code-done · ${item.projects.join(',')} · ${prRef(item)} · sha ${sha7Of(item)} · chưa có kết luận CI`;
}

export function ciRedLine(item: TodoItem, round: number): string {
  const jobs = item.ci?.failed.length ? ` · job lỗi: ${item.ci.failed.join(', ')}` : '';
  return `#${item.id} CI đỏ (vòng ${round}/${CI_MAX_FIX_ROUNDS}, đang giao worker sửa)${ciTail(item)}${jobs}`;
}

export function ciBlockedLine(item: TodoItem, why?: string): string {
  const text = why ?? `CI đỏ quá ${CI_MAX_FIX_ROUNDS}/${CI_MAX_FIX_ROUNDS} vòng`;
  return `#${item.id} blocked · ${text}${ciTail(item)} · cần kiểm tra thủ công`;
}

/** Red for infrastructure reasons (cancelled, timed out): reported, never handed to the worker. */
export function ciInfraLine(item: TodoItem): string {
  const reason = shorten(item.ci?.reason ?? 'CI bị huỷ hoặc timeout', 120);
  return `#${item.id} CI đỏ (${reason})${ciTail(item)} · không giao worker`;
}

export function ciNoneLine(item: TodoItem): string {
  const reason = shorten(item.ci?.reason ?? 'không rõ lý do', NOTIFY_ERROR_MAX);
  return `#${item.id} chưa kiểm được CI${ciTail(item)} · lý do: ${reason}`;
}

/** ` · [PR #12](url) · sha abc1234`, or nothing when no PR is attached. */
function ciTail(item: TodoItem): string {
  return item.pr ? ` · ${prRef(item)} · sha ${sha7Of(item)}` : '';
}

function failedLine(item: TodoItem): string {
  if (item.preview) {
    const raw = redactSecrets(item.preview.blockedMessage ?? item.error ?? '');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const summary = shorten(lines[0] ?? '', NOTIFY_ERROR_MAX);
    const tail = lines.slice(1, 101);
    const head = `#${item.id} ${item.state}${summary ? `: ${summary}` : ''}`;
    return tail.length > 0 ? `${head}\n${tail.join('\n')}` : head;
  }
  const why = item.error ? `: ${shorten(item.error, NOTIFY_ERROR_MAX)}` : '';
  return `#${item.id} ${item.state}${why}`;
}

function askLine(item: TodoItem): string {
  return `#${item.id} cần trả lời: "${shorten(item.question ?? '', NOTIFY_QUESTION_MAX)}"`;
}

/**
 * Events this pass would report; nothing is remembered until a send succeeds.
 *
 * For preview items, `done` is suppressed until `preview.phase === 'ready'`. A todo whose CI is
 * still unread reports `code-done` instead of `done`, so the bot acts without a false pass.
 */
export function pendingNotifications(
  queue: TodoQueue,
  ciBlocks: (item: TodoItem) => boolean = () => false,
): TodoNotification[] {
  const out: TodoNotification[] = [];
  for (const item of queue.items) {
    // The thread is resolved now, so a new `defaults.notifyThread` reaches an old todo too.
    const thread = notifyThreadOf(item, queue);
    if (!thread) continue;
    const reported = new Set(item.notified ?? []);
    const add = (kind: NotifyKind, line: string): void => {
      const key = eventKey(item, kind, kind === 'ask' ? item.question ?? null : null);
      if (reported.has(key)) return;
      // A gave-up event stays unsent until the attempt (or the thread) changes; a record written
      // before the key existed keeps the old behaviour of stopping every event of that todo.
      if (item.notifyGaveUp && (item.notifyGaveUpKey === undefined
        || item.notifyGaveUpKey === `${thread}|${key}`)) return;
      out.push({ item, thread, key, line });
    };
    if (item.state === 'work-done' && item.preview?.phase === 'building') {
      add('preview-building', previewBuildStartLine(item));
      continue;
    }
    if (item.state === 'done') {
      if (item.preview && item.preview.phase !== 'ready') {
        continue;
      }
      if (ciBlocks(item)) {
        add('code-done', codeDoneLine(item));
        continue;
      }
      add('done', doneLine(item));
      continue;
    }
    if (NOTIFY_FAILED_STATES.includes(item.state)) {
      // A blocked-by-CI todo was already reported with its own CI line; one report per stop.
      if (!(item.state === 'blocked' && item.ci?.state === 'red')) add('failed', failedLine(item));
    }
    else if (item.state === 'running' && item.needsInput && item.question) add('ask', askLine(item));
  }
  return out;
}

/** The notification kind of one event, read from its key — never from the todo state. */
function notifyKindOf(event: TodoNotification): string {
  const prefix = /^([a-z-]+)#/.exec(event.key)?.[1];
  const kinds: readonly string[] = ['done', 'failed', 'ask', 'preview-building', 'code-done', 'ci-red', 'ci-blocked', 'ci-none'];
  return (prefix && kinds.includes(prefix)) ? prefix : event.item.state;
}

/**
 * Cap the rendered footer at `NOTIFY_PROMPT_MAX_CHARS` with an ellipsis. The cut never lands
 * inside a `{placeholder}` (a dangling `{` is dropped with its token) and never drops the
 * built-in default's "do not approve/merge" clause when the text carries it.
 */
function capNotifyPrompt(text: string): string {
  if (text.length <= NOTIFY_PROMPT_MAX_CHARS) return text;
  const clause = 'KHÔNG approve/merge';
  let head = text.slice(0, NOTIFY_PROMPT_MAX_CHARS - 1);
  const open = head.lastIndexOf('{');
  if (open > head.lastIndexOf('}')) head = head.slice(0, open);
  head = head.trimEnd();
  if (text.includes(clause) && !head.includes(clause)) {
    head = `${head.slice(0, NOTIFY_PROMPT_MAX_CHARS - 1 - clause.length - 1).trimEnd()} ${clause}`;
  }
  return `${head}…`;
}

/**
 * Render the one-line prompt for one batch. `{event}`/`{state}` are the notification kind, read from
 * the event key rather than the todo state. One pass only: values
 * inserted are never re-scanned, unknown `{tokens}` stay literal, and per-todo values of a merged
 * message join with `, ` (empty ones dropped). `{ids}` renders `#1,#2`.
 */
function renderNotifyPrompt(events: TodoNotification[], prompt: string | null | undefined): string {
  const template = notifyPromptTemplate(prompt);
  const rows = events.map((event) => {
    const kind = notifyKindOf(event);
    return {
      event: kind,
      state: kind,
      project: event.item.projects.join(','),
      name: event.item.name,
      branch: event.item.branch ?? '',
      worktree: event.item.worktreePath ?? '',
    };
  });
  const joined = (field: keyof (typeof rows)[number]): string =>
    rows.map((row) => row[field]).filter(Boolean).join(', ');
  const values: Record<string, string> = {
    ids: events.map((event) => `#${event.item.id}`).join(','),
    count: String(events.length),
    event: joined('event'),
    state: joined('state'),
    project: joined('project'),
    name: joined('name'),
    branch: joined('branch'),
    worktree: joined('worktree'),
    // A batch is one thread by construction, so the thread renders once, not once per todo.
    thread: events[0]?.thread ?? '',
  };
  const rendered = template.replace(/\{([^{}]+)\}/g, (whole, token: string) =>
    (Object.prototype.hasOwnProperty.call(values, token) ? values[token] : whole));
  return capNotifyPrompt(rendered);
}

/** One message per thread: the first line carries the header, the rest are plain events. */
export function buildNotificationText(
  events: TodoNotification[],
  notifyPrompt?: string | null,
  home?: string,
): string {
  const bundleLines: string[] = [];
  if (home) {
    const seenIds = new Set<number>();
    for (const event of events) {
      if (!event.key.startsWith('done#')) continue;
      if (seenIds.has(event.item.id)) continue;
      seenIds.add(event.item.id);
      const bundle = loadEvidenceBundle(home, event.item.id);
      if (bundle) bundleLines.push(...renderEvidenceBundleNotifyLines(bundle));
    }
  }
  return [
    `[intec todo] ${events[0].line}`,
    ...events.slice(1).map((e) => e.line),
    ...bundleLines,
    renderNotifyPrompt(events, notifyPrompt),
  ].join('\n');
}

/**
 * One id for the whole message, so a retry never posts twice. It reads as
 * `intec-todo-<id>-<kind>-r<round>` (plus `-<question hash>` for `ask`) and joins several
 * events with `_`; past 80 characters the joined keys are hashed instead. Deterministic, and
 * every branch stays inside the `openmausbot send --send-id` charset.
 */
export function notificationSendId(events: TodoNotification[]): string {
  const parts = events
    .map((event) => ({ id: event.item.id, part: eventSendIdPart(event) }))
    .sort((a, b) => (a.id - b.id) || a.part.localeCompare(b.part))
    .map((entry) => entry.part);
  const joined = parts.join(SEND_ID_JOIN);
  return joined.length + SEND_ID_PREFIX.length > SEND_ID_MAX
    ? `${SEND_ID_PREFIX}${shortHash(joined, SEND_ID_HASH_CHARS)}`
    : `${SEND_ID_PREFIX}${joined}`;
}

/** `22-done-r0` / `22-ask-r0-<hash6>`; deterministic per event. */
function eventSendIdPart(event: TodoNotification): string {
  const match = /^(done|failed|ask)#(\d+)(?::([0-9a-f]+))?$/.exec(event.key);
  if (!match) return `${event.item.id}-event-${shortHash(event.key, 6)}`;
  const [, kind, round, questionHash] = match;
  const tail = kind === 'ask' ? `-${(questionHash ?? shortHash('')).slice(0, 6)}` : '';
  return `${event.item.id}-${kind}-r${round}${tail}`;
}

/** A known-good id for `intec todo notify-test`; derived from the thread, never from time. */
export function notifyTestSendId(thread: string): string {
  return `${SEND_ID_PREFIX}notifytest-${shortHash(thread, 8)}`;
}

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The chat CLI is a `#!/usr/bin/env node` script and `intec web` runs without a PATH, so
 * the env var wins, then PATH, then the default global install under this home.
 */
export function resolveNotifyExecutable(home: string): string | null {
  const explicit = normalizeOptional(process.env.OPENMAUSBOT_CLI_COMMAND);
  if (explicit) {
    const found = path.isAbsolute(explicit) ? explicit : findOnPath(explicit);
    if (found) return found;
  }
  const onPath = findOnPath('openmausbot');
  if (onPath) return onPath;
  const global = path.join(home, '.npm-global', 'bin', 'openmausbot');
  return isExecutableFile(global) ? global : null;
}

/** The CLI needs node; a service PATH does not always carry the running one. */
function notifyEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter) };
}

/** stderr/stdout arrive as a string or a buffer depending on the spawn options. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf-8');
  return '';
}

/** The CLI's own reason, without the exec wrapper's echoed command line and message text. */
function notifyErrorText(e: unknown): string {
  const o = (e && typeof e === 'object' ? e : {}) as { stderr?: unknown; stdout?: unknown; message?: unknown; status?: unknown };
  for (const key of ['stderr', 'stdout'] as const) {
    const line = textOf(o[key]).split('\n').map((l) => l.trim()).find(Boolean);
    if (line) return line;
  }
  const message = typeof o.message === 'string' ? o.message : String(e);
  // `Command failed: <cmd>` carries the message body and send id, so it says nothing repeatable.
  const reason = message.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => !l.startsWith('Command failed:'));
  if (reason) return reason;
  return `openmausbot send failed${typeof o.status === 'number' ? ` (exit ${o.status})` : ''}`;
}

/** One chat message; a missing CLI or a failed send comes back as a result, never as a throw. */
export function sendChatMessage(home: string, thread: string, text: string, sendId: string): NotifyResult {
  const cmd = resolveNotifyExecutable(home);
  if (!cmd) {
    return { ok: false, error: 'openmausbot not found (set OPENMAUSBOT_CLI_COMMAND or put it on PATH)' };
  }
  try {
    execFileSync(cmd, ['send', '--thread', thread, '--text', text, '--send-id', sendId], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: NOTIFY_TIMEOUT_MS,
      env: notifyEnv(),
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: shorten(notifyErrorText(e), 300) };
  }
}

/** What `intec todo notify-test` found; nothing is ever sent for real. */
export interface NotifyProbe {
  ok: boolean;
  cli: string | null;
  sendId: string;
  output: string;
}

/** Runs `openmausbot send --dry-run` with an id built the same way a real report builds it. */
export function probeNotifyThread(home: string, thread: string): NotifyProbe {
  const cli = resolveNotifyExecutable(home);
  const sendId = notifyTestSendId(thread);
  if (!cli) {
    return {
      ok: false,
      cli: null,
      sendId,
      output: 'openmausbot not found (set OPENMAUSBOT_CLI_COMMAND or put it on PATH)',
    };
  }
  const text = '[intec todo] notify test — no message is sent';
  try {
    const output = execFileSync(
      cli,
      ['send', '--thread', thread, '--text', text, '--send-id', sendId, '--dry-run'],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: NOTIFY_TIMEOUT_MS, env: notifyEnv() },
    );
    return { ok: true, cli, sendId, output: output.trim() };
  } catch (e) {
    return { ok: false, cli, sendId, output: shorten(errorText(e), 500) };
  }
}

/**
 * Marks the reported events as sent, clears the last error, and stamps the send time.
 * The message already left, so a busy queue is waited out instead of losing that fact.
 */
function recordNotified(home: string, events: TodoNotification[], nowIso: string, log: (line: string) => void): void {
  withLockRetry(home, () => {
    const queue = loadTodos(home);
    let changed = false;
    for (const event of events) {
      const item = queue.items.find((i) => i.id === event.item.id);
      if (!item) continue;
      const keys = new Set(item.notified ?? []);
      if (!keys.has(event.key)) {
        keys.add(event.key);
        item.notified = [...keys];
        changed = true;
      }
      item.notifyError = undefined;
      item.notifyAttempts = undefined;
      item.notifyGaveUp = undefined;
      item.lastNotifyAt = nowIso;
      changed = true;
    }
    if (changed) saveTodos(home, queue);
  }, log);
}

/**
 * Remembers a failed send on every item it covered, so `todo list` and the web drawer show it.
 * Returns whether the error text is new, plus whether the item just reached the retry cap; the
 * caller logs only then, so a broken notify path does not print the same line every 90s pass.
 */
function recordNotifyFailure(
  home: string,
  events: TodoNotification[],
  error: string,
  nowIso: string,
  log: (line: string) => void,
): { log: boolean; attempts: number; gaveUp: boolean } {
  const text = shorten(error, NOTIFY_ERROR_MAX);
  return withLockRetry(home, () => {
    const queue = loadTodos(home);
    const maxAttempts = resolveNotifyMaxAttempts(queue);
    let log = false;
    let attempts = 0;
    let gaveUp = false;
    for (const event of events) {
      const item = queue.items.find((i) => i.id === event.item.id);
      if (!item) continue;
      const previous = item.notifyError ?? null;
      const tag = `${event.thread}|${event.key}`;
      // A new attempt or a new thread is a new message: its retry budget starts over, otherwise
      // the cap reached by the previous one would swallow it on the very first failure.
      const rearmed = item.notifyGaveUp !== undefined && item.notifyGaveUpKey !== undefined
        && item.notifyGaveUpKey !== tag;
      if (rearmed) {
        item.notifyGaveUp = undefined;
        item.notifyGaveUpKey = undefined;
      }
      const next = rearmed ? 1 : (item.notifyAttempts ?? 0) + 1;
      item.notifyError = text;
      item.notifyAttempts = next;
      item.lastNotifyAt = nowIso;
      attempts = Math.max(attempts, next);
      if (previous !== text || next === 1) log = true;
      if (next >= maxAttempts && item.notifyGaveUp === undefined) {
        item.notifyGaveUp = nowIso;
        item.notifyGaveUpKey = tag;
        gaveUp = true;
      }
    }
    saveTodos(home, queue);
    return { log, attempts, gaveUp };
  }, log);
}

/**
 * Rendered texts kept in this process, keyed by home + thread + send id: a retry after a failed
 * send reuses the exact bytes even if `defaults.notifyPrompt` changed in between. A fresh
 * process re-renders, where the send id still dedupes a copy that actually landed.
 */
const renderedNotifyTexts = new Map<string, string>();

/** One message per thread, then one short lock to remember what went out or what broke. */
export function notifyThreads(
  home: string,
  pending: TodoNotification[],
  options: RunOptions,
  log: (line: string) => void,
  nowIso: string,
  notifyPrompt?: string,
): void {
  if (pending.length === 0) return;
  const notify = options.notify ?? ((thread, text, sendId) => sendChatMessage(home, thread, text, sendId));
  const threads = new Map<string, TodoNotification[]>();
  for (const event of pending) threads.set(event.thread, [...(threads.get(event.thread) ?? []), event]);
  const sentByThread = new Map<string, TodoNotification[]>();
  for (const [thread, events] of threads) {
    const sendId = notificationSendId(events);
    const cacheKey = `${home}\n${thread}\n${sendId}`;
    let text = renderedNotifyTexts.get(cacheKey);
    if (text === undefined) {
      text = buildNotificationText(events, notifyPrompt, home);
      renderedNotifyTexts.set(cacheKey, text);
    }
    const result = notify(thread, text, sendId);
    if (result.ok) {
      renderedNotifyTexts.delete(cacheKey);
      sentByThread.set(thread, events);
      continue;
    }
    let firstAttempt = true;
    let attempts = 0;
    let gaveUp = false;
    try {
      const recorded = recordNotifyFailure(home, events, result.error, nowIso, log);
      firstAttempt = recorded.attempts <= 1;
      attempts = recorded.attempts;
      gaveUp = recorded.gaveUp;
      if (!recorded.log && !gaveUp) continue;
    } catch (e) {
      // Another pass holds the queue; still say it failed rather than swallow the only clue.
      log(`could not record the notify failure for ${thread}: ${errorText(e)} — the next pass tries again`);
    }
    const suffix = firstAttempt || attempts <= 1 ? '' : ` (attempt ${attempts})`;
    if (gaveUp) {
      // One line per event: the queue stops calling the chat CLI until a person looks.
      log(`could not notify ${thread}${suffix}: ${result.error} — gave up after ${attempts} attempt(s);`
        + ` the queue will not send this event again (intec todo show ${events.map((e) => `#${e.item.id}`).join(', ')})`);
      continue;
    }
    log(`could not notify ${thread}: ${result.error}${suffix} — the next pass sends it again`);
  }
  const sent = [...sentByThread.values()].flat();
  if (sent.length === 0) return;
  try {
    recordNotified(home, sent, nowIso, log);
    for (const [thread, events] of sentByThread) {
      log(`notified ${events.map((e) => `#${e.item.id}`).join(', ')} -> ${thread}`);
    }
  } catch (e) {
    // The message left but the queue could not record it; say so, because the next pass sends it
    // again (the same send id keeps the bot from posting twice).
    log(`notified ${sent.map((s) => `#${s.item.id}`).join(', ')} but could not record it`
      + ` — the next pass sends it again: ${errorText(e)}`);
  }
}

