import fs from "node:fs";
import path from "node:path";
import type { OrcaRun } from "../projects.js";
import type { LegacyReviewer, TodoItem, TodoQueue } from "./types.js";
import { asRecord, errorMessageOf, errorText } from "./store.js";

/**
 * intec used to review a finished todo in a second agent session. That review is gone; a queue
 * written before the upgrade is folded once, while it is read, so the upgrade neither reports a
 * todo twice nor lets work an old reviewer stopped pass as finished. The old keys are never
 * written back, so the next save drops them. The one thing that outlives the fold is
 * `legacyReviewer`: a reviewer still running at the upgrade, kept until `todo run` has stopped it.
 */

const OLD_REVIEW_NOTICE = /^review-(agreed|blocked)#\d+$/;
const OLD_REVIEW_LOCK = /^review-(\d+)\.lock$/;
const BLOCKED_PREFIX = 'review cũ đã chặn';

export type { LegacyReviewer } from "./types.js";

/** The reviewer an older intec left open for this todo, until `todo run` stops it. */
export function legacyReviewerOf(item: TodoItem): LegacyReviewer | null {
  return item.legacyReviewer ?? null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function positivePid(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Reads the `legacyReviewer` intec itself wrote; anything malformed reads as "nothing left to stop"
 * rather than blocking the queue on a field no person edits.
 */
export function parseLegacyReviewer(raw: unknown): LegacyReviewer | undefined {
  const o = record(raw);
  if (!o) return undefined;
  const pid = positivePid(o.pid);
  const terminals = Array.isArray(o.terminals)
    ? [...new Set(o.terminals.filter((handle): handle is string => typeof handle === 'string' && handle.length > 0))]
    : [];
  if (pid === undefined && terminals.length === 0) return undefined;
  return { ...(pid === undefined ? {} : { pid }), terminals };
}

/**
 * The follow-up round an old review reported in: the follow-ups that already existed when its
 * last message was written. Without a dated message, the round the todo is in now.
 */
function reviewRound(item: TodoItem, review: Record<string, unknown> | null): number {
  const followUps = item.followUps ?? [];
  const messages = Array.isArray(review?.messages) ? review.messages : [];
  let last = Number.NaN;
  for (const message of messages) {
    const at = Date.parse(typeof record(message)?.at === 'string' ? (record(message)?.at as string) : '');
    if (Number.isFinite(at) && (!Number.isFinite(last) || at > last)) last = at;
  }
  if (!Number.isFinite(last)) return followUps.length;
  return followUps.filter((entry) => Date.parse(entry.at) <= last).length;
}

function markReported(item: TodoItem, key: string): void {
  const notified = item.notified ?? [];
  if (!notified.includes(key)) item.notified = [...notified, key];
}

/**
 * Where a person goes from a todo the old review stopped. A preview todo is requeued on its own
 * worktree by `unblock`; any other todo is `failed`, the one state `todo send` continues on the
 * same worktree and branch (`unblock` would dispatch it again from scratch).
 */
function blockedHint(item: TodoItem, why: string): string {
  return item.preview
    ? `${BLOCKED_PREFIX}: ${why}; sửa trên branch hiện tại rồi \`intec todo unblock ${item.id}\``
    : `${BLOCKED_PREFIX}: ${why}; sửa tiếp trên branch hiện tại: \`intec todo send ${item.id} "<yêu cầu sửa>"\``;
}

/**
 * Applies what an old `review` block concluded to the todo that carried it:
 * - a review that already reported (`review-agreed#n` / `review-blocked#n`) becomes the matching
 *   `done#<round>` / `failed#<round>` key, so that news is not sent twice, and the old key is
 *   dropped, so it can never hide the news of a later round;
 * - a `blocked` review on a `done` todo stops the todo, so its work never reaches a PR unseen;
 * - a `queued`/`running` review leaves its child and terminals on `legacyReviewer` for `todo run`
 *   to stop. Its verdict never reached anyone, so the plain `done` news still goes out.
 */
export function migrateLegacyReview(raw: Record<string, unknown>, item: TodoItem): void {
  const review = record(raw.review);
  const oldKeys = (item.notified ?? []).filter((key) => OLD_REVIEW_NOTICE.test(key));
  if (oldKeys.length > 0) {
    const round = reviewRound(item, review);
    item.notified = (item.notified ?? []).filter((key) => !OLD_REVIEW_NOTICE.test(key));
    if (oldKeys.some((key) => key.startsWith('review-agreed#'))) markReported(item, `done#${round}`);
    if (oldKeys.some((key) => key.startsWith('review-blocked#'))) markReported(item, `failed#${round}`);
  }

  // A preview todo the old review loop blocked keeps its state, with the same way out.
  if (item.state === 'blocked' && item.preview?.blockedReason === 'review'
    && !item.error?.startsWith(BLOCKED_PREFIX)) {
    item.error = blockedHint(item, item.preview.blockedMessage ?? item.error ?? 'review blocked');
    item.preview.blockedMessage = item.error;
  }

  if (!review) return;
  const state = typeof review.state === 'string' ? review.state : '';
  if (state === 'blocked' && item.state === 'done') {
    const why = typeof review.error === 'string' && review.error.trim() ? review.error.trim() : 'không rõ lý do';
    item.error = blockedHint(item, why);
    if (item.preview) {
      item.state = 'blocked';
      item.preview.blockedReason = 'review';
      item.preview.blockedMessage = item.error;
    } else {
      item.state = 'failed';
    }
    return;
  }
  if (state !== 'queued' && state !== 'running') return;
  const terminals = new Set<string>(item.legacyReviewer?.terminals ?? []);
  if (Array.isArray(review.reviewerTerminals)) {
    for (const handle of review.reviewerTerminals) if (typeof handle === 'string' && handle) terminals.add(handle);
  }
  if (typeof review.reviewerTerminal === 'string' && review.reviewerTerminal) terminals.add(review.reviewerTerminal);
  const pid = positivePid(review.pid) ?? item.legacyReviewer?.pid;
  if (pid === undefined && terminals.size === 0) return;
  item.legacyReviewer = { ...(pid === undefined ? {} : { pid }), terminals: [...terminals] };
}

/** How the cleanup stops an old review child, injectable so a test never signals a real process. */
export interface LegacyReviewControl {
  /** Whether a pid still runs this todo's old `intec todo review <id>` child. */
  matches?: (id: number, pid: number) => boolean;
  /** Whether a pid still exists at all; a pid that is gone needs no proof and no signal. */
  alive?: (pid: number) => boolean;
  kill?: (pid: number) => void;
}

const NODE_BINARY = /^node(js)?(\d+)?(\.exe)?$/;
const INTEC_SCRIPT = /^(cli\.js|intec)$/;

/**
 * Whether an argv is this todo's old review child: node running intec's `cli.js` (or the `intec`
 * bin link that points at it) with `todo review <id>`, which is how the old runner started it.
 */
export function isOldReviewCommandLine(argv: readonly string[], id: number): boolean {
  if (argv.length < 4 || !NODE_BINARY.test(path.basename(argv[0]))) return false;
  for (let index = 1; index + 2 < argv.length; index++) {
    if (argv[index] !== 'todo' || argv[index + 1] !== 'review' || argv[index + 2] !== String(id)) continue;
    const script = argv[index - 1];
    return index >= 2 && INTEC_SCRIPT.test(path.basename(script));
  }
  return false;
}

/**
 * Pids are reused, so a recorded pid alone never proves that a stranger's process is the old review
 * child: `/proc/<pid>/cmdline` has to name it. Without `/proc` nothing is proven.
 */
export function oldReviewChildMatches(id: number, pid: number): boolean {
  try {
    return isOldReviewCommandLine(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean), id);
  } catch {
    return false;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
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

/** Orca's answer for a handle it no longer knows: the terminal is already closed. */
const TERMINAL_GONE = /not found|no such|unknown terminal|does not exist/i;

/**
 * Stops what an older intec left reviewing: every `review-<id>.lock` names the child that holds it,
 * and a todo's `legacyReviewer` names its child and reviewer terminals. A live child is only
 * signalled when its command line proves it is that review; one that cannot be proven keeps its
 * lock and its record, so the next pass (or a person) decides. A terminal Orca fails to close
 * stays recorded and is tried again next pass. What was settled is removed from the todo, so the
 * caller's next save drops it. Returns the todo ids cleaned up completely.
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
  const alive = control.alive ?? pidAlive;
  const kill = control.kill ?? ((pid: number) => process.kill(pid, 'SIGTERM'));
  const targets = new Map<number, { pids: Set<number>; lock: string | null; item?: TodoItem }>();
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
    if (!item.legacyReviewer) continue;
    const entry = target(item.id);
    entry.item = item;
    if (item.legacyReviewer.pid !== undefined) entry.pids.add(item.legacyReviewer.pid);
  }

  const cleaned: number[] = [];
  for (const [id, entry] of [...targets].sort(([a], [b]) => a - b)) {
    const unsettled = new Set<number>();
    for (const pid of entry.pids) {
      if (pid === process.pid || !alive(pid)) continue;
      if (!matches(id, pid)) {
        unsettled.add(pid);
        log(`todo #${id}: pid ${pid} còn chạy nhưng không chứng minh được là review cũ (intec todo review ${id}); `
          + 'giữ lock, không dừng — tự kiểm rồi xoá review-<id>.lock nếu đúng là tiến trình khác');
        continue;
      }
      try {
        kill(pid);
        log(`todo #${id}: đã dừng review cũ pid ${pid} (intec không còn tự review)`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') continue;
        unsettled.add(pid);
        log(`todo #${id}: không dừng được review cũ pid ${pid}: ${errorText(e)}`);
      }
    }
    const openTerminals: string[] = [];
    for (const handle of entry.item?.legacyReviewer?.terminals ?? []) {
      try {
        const out = run(cmd, ['terminal', 'close', '--terminal', handle, '--json']);
        const parsed = out.trim() ? asRecord(JSON.parse(out), 'orca terminal close output') : {};
        if (parsed.ok === false) throw new Error(errorMessageOf(parsed));
      } catch (e) {
        const why = errorText(e);
        if (TERMINAL_GONE.test(why)) continue;
        openTerminals.push(handle);
        log(`todo #${id}: không đóng được terminal reviewer cũ ${handle}, thử lại lượt sau: ${why}`);
      }
    }
    if (entry.lock && unsettled.size === 0) fs.rmSync(entry.lock, { force: true });
    if (entry.item) {
      const own = entry.item.legacyReviewer?.pid;
      const pid = own !== undefined && unsettled.has(own) ? own : undefined;
      if (pid === undefined && openTerminals.length === 0) delete entry.item.legacyReviewer;
      else entry.item.legacyReviewer = { ...(pid === undefined ? {} : { pid }), terminals: openTerminals };
    }
    if (unsettled.size === 0 && openTerminals.length === 0) {
      cleaned.push(id);
      log(`todo #${id}: đã dọn review cũ (lock, tiến trình, terminal reviewer)`);
    }
  }
  return cleaned;
}
