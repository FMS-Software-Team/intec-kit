import fs from "node:fs";
import path from "node:path";
import type { OrcaRun } from "../projects.js";
import type { TodoItem, TodoQueue } from "./types.js";
import { asRecord, errorMessageOf, errorText } from "./store.js";

/**
 * intec used to review a finished todo in a second agent session. That review is gone; a queue
 * written before the upgrade is folded once, while it is read, so the upgrade neither reports a
 * todo twice nor lets work an old reviewer stopped pass as finished. The old keys are never
 * written back, so the next save drops them.
 */

const OLD_REVIEW_NOTICE = /^review-(agreed|blocked)#\d+$/;
const OLD_REVIEW_LOCK = /^review-(\d+)\.lock$/;
const BLOCKED_PREFIX = 'review cũ đã chặn';

/** A reviewer an older intec left open for one todo: its child pid and its Orca terminals. */
export interface LegacyReviewer {
  pid?: number;
  terminals: string[];
}

/**
 * Kept beside the parsed todo rather than on it, so it is never serialized, sent to the web or
 * printed by `--json`; it lives only as long as the todo object read from the old file.
 */
const LEGACY_REVIEWERS = new WeakMap<TodoItem, LegacyReviewer>();

/** The reviewer an older intec left open for this todo, until `todo run` stops it. */
export function legacyReviewerOf(item: TodoItem): LegacyReviewer | null {
  return LEGACY_REVIEWERS.get(item) ?? null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function markReported(item: TodoItem, kind: 'done' | 'failed'): void {
  const key = `${kind}#${item.followUps?.length ?? 0}`;
  const notified = item.notified ?? [];
  if (!notified.includes(key)) item.notified = [...notified, key];
}

function blockedHint(item: TodoItem, why: string): string {
  return `${BLOCKED_PREFIX}: ${why}; sửa rồi \`intec todo unblock ${item.id}\``;
}

/**
 * Applies what an old `review` block concluded to the todo that carried it:
 * - a review that already reported (`review-agreed#n` / `review-blocked#n`) marks the matching
 *   `done`/`failed` news as sent, so the plain event does not go out a second time;
 * - a `blocked` review on a `done` todo blocks the todo, so its work never reaches a PR unseen;
 * - a `queued`/`running` review leaves its child and terminals for the next `todo run` to stop,
 *   and the todo counts as reviewed: `done`, with its news marked as sent.
 */
export function migrateLegacyReview(raw: Record<string, unknown>, item: TodoItem): void {
  const notified = item.notified ?? [];
  if (notified.some((key) => OLD_REVIEW_NOTICE.test(key))) markReported(item, 'done');
  if (notified.some((key) => key.startsWith('review-blocked#'))) markReported(item, 'failed');

  // A preview todo the old review loop blocked keeps its state, with the same way out.
  if (item.state === 'blocked' && item.preview?.blockedReason === 'review'
    && !item.error?.startsWith(BLOCKED_PREFIX)) {
    item.error = blockedHint(item, item.preview.blockedMessage ?? item.error ?? 'review blocked');
    item.preview.blockedMessage = item.error;
  }

  const review = record(raw.review);
  if (!review) return;
  const state = typeof review.state === 'string' ? review.state : '';
  if (state === 'blocked' && item.state === 'done') {
    const why = typeof review.error === 'string' && review.error.trim() ? review.error.trim() : 'không rõ lý do';
    item.state = 'blocked';
    item.error = blockedHint(item, why);
    if (item.preview) {
      item.preview.blockedReason = 'review';
      item.preview.blockedMessage = item.error;
    }
    return;
  }
  if (state !== 'queued' && state !== 'running') return;
  const pid = typeof review.pid === 'number' && Number.isInteger(review.pid) && review.pid > 0 ? review.pid : undefined;
  const terminals = new Set<string>();
  if (Array.isArray(review.reviewerTerminals)) {
    for (const handle of review.reviewerTerminals) if (typeof handle === 'string' && handle) terminals.add(handle);
  }
  if (typeof review.reviewerTerminal === 'string' && review.reviewerTerminal) terminals.add(review.reviewerTerminal);
  LEGACY_REVIEWERS.set(item, { ...(pid === undefined ? {} : { pid }), terminals: [...terminals] });
  if (item.state === 'done') markReported(item, 'done');
}

/** How the cleanup stops an old review child, injectable so a test never signals a real process. */
export interface LegacyReviewControl {
  /** Whether a pid still runs this todo's old `intec todo review <id>` child. */
  matches?: (id: number, pid: number) => boolean;
  kill?: (pid: number) => void;
}

/**
 * Pids are reused, so a recorded pid alone never proves that a stranger's process is the old review
 * child: `/proc/<pid>/cmdline` has to name `todo review <id>`. Without `/proc` nothing is killed.
 */
export function oldReviewChildMatches(id: number, pid: number): boolean {
  try {
    const parts = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean);
    const index = parts.indexOf('review');
    return index > 0
      && parts[index - 1] === 'todo'
      && parts[index + 1] === String(id)
      && parts.some((part) => part.endsWith('cli.js'));
  } catch {
    return false;
  }
}

function configDir(home: string): string {
  return path.join(home, '.config', 'intec');
}

function lockHolder(file: string): number | null {
  try {
    const pid = Number(fs.readFileSync(file, 'utf-8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Stops what an older intec left reviewing: every `review-<id>.lock` names the child that holds it,
 * and a todo read from an old `running` review names its pid and reviewer terminals. A child is
 * only signalled when its command line proves it is that review; the lock goes either way, since
 * nothing takes it any more. Returns the todo ids it cleaned up.
 */
export function stopLegacyReviewers(
  home: string,
  queue: TodoQueue,
  cmd: string,
  run: OrcaRun,
  log: (line: string) => void,
  control: LegacyReviewControl = {},
): number[] {
  const matches = control.matches ?? oldReviewChildMatches;
  const kill = control.kill ?? ((pid: number) => process.kill(pid, 'SIGTERM'));
  const targets = new Map<number, { pids: Set<number>; lock: string | null; reviewer?: LegacyReviewer }>();
  const target = (id: number) => {
    let entry = targets.get(id);
    if (!entry) {
      entry = { pids: new Set(), lock: null };
      targets.set(id, entry);
    }
    return entry;
  };
  let names: string[] = [];
  try {
    names = fs.readdirSync(configDir(home));
  } catch {
    names = [];
  }
  for (const name of names) {
    const match = OLD_REVIEW_LOCK.exec(name);
    if (!match) continue;
    const entry = target(Number(match[1]));
    entry.lock = path.join(configDir(home), name);
    const holder = lockHolder(entry.lock);
    if (holder !== null) entry.pids.add(holder);
  }
  for (const item of queue.items) {
    const reviewer = LEGACY_REVIEWERS.get(item);
    if (!reviewer) continue;
    const entry = target(item.id);
    entry.reviewer = reviewer;
    if (reviewer.pid !== undefined) entry.pids.add(reviewer.pid);
    LEGACY_REVIEWERS.delete(item);
  }
  for (const [id, entry] of targets) {
    for (const pid of entry.pids) {
      if (pid === process.pid || !matches(id, pid)) continue;
      try {
        kill(pid);
        log(`todo #${id}: đã dừng review cũ pid ${pid} (intec không còn tự review)`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') log(`todo #${id}: không dừng được review cũ pid ${pid}: ${errorText(e)}`);
      }
    }
    for (const handle of entry.reviewer?.terminals ?? []) {
      try {
        const out = run(cmd, ['terminal', 'close', '--terminal', handle, '--json']);
        const parsed = out.trim() ? asRecord(JSON.parse(out), 'orca terminal close output') : {};
        if (parsed.ok === false) throw new Error(errorMessageOf(parsed));
      } catch (e) {
        // A terminal that is already gone is the outcome wanted here.
        log(`todo #${id}: không đóng được terminal reviewer cũ ${handle}: ${errorText(e)}`);
      }
    }
    if (entry.lock) fs.rmSync(entry.lock, { force: true });
    log(`todo #${id}: đã dọn review cũ (lock, tiến trình, terminal reviewer)`);
  }
  return [...targets.keys()].sort((a, b) => a - b);
}
