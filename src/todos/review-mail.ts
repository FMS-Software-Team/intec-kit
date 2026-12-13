import fs from "node:fs";
import path from "node:path";
import {piTurnAfter, readPiSessionMail, upstreamFailure,
  type PiSessionMessage,
} from "../pi-session.js";
import { type OrcaRun, type ProjectRegistry } from "../projects.js";
import {
  NOTIFY_DEFAULT_MAX_ATTEMPTS, REVIEW_ERROR_MAX, REVIEW_HISTORY_BUDGET, REVIEW_PROTOCOL_REMINDERS,
  REVIEW_READ_RETRIES, REVIEW_TERMINAL_ROWS, REVIEW_TEXT_MAX, REVIEW_TRANSCRIPT_LIMIT,
  REVIEW_UPSTREAM_RETRIES, REVIEW_UPSTREAM_RETRY_BASE_MS, REVIEW_UPSTREAM_RETRY_CAP_MS,
  REVIEW_VIAS, TODO_MAIL_KINDS,
  type ReviewChannel, type ReviewState, type ReviewVia, type TodoItem, type TodoMail,
  type TodoMailKind, type TodoQueue, type TodoReview,
} from "./types.js";
import {
  asRecord, errorMessageOf, errorText, obj, resolveNotifyMaxAttempts, resolveReview,
  resolveReviewer, resolveRunner, resolveTurnTimeoutSeconds, shorten, 
  type ResolvedReview,
} from "./store.js";
import {liveTerminals, reviewerHandles, typeInto,
} from "./orca.js";

const REVIEW_MAIL_OPEN = '<intec-mail';
const REVIEW_MAIL_CLOSE = '</intec-mail>';

/**
 * The block an agent is asked to copy. The nonce stays a literal placeholder here: the prompt is
 * echoed by the terminal it was typed into, and an echo must never be readable as an answer.
 */
const REVIEW_MAIL_SHAPE = `${REVIEW_MAIL_OPEN} nonce="<nonce>" kind="findings" blocking="2">`;

/** The line intec types before each request; terminal reads start after it. */
function reviewMarker(round: number, nonce: string): string {
  return `[intec-review vòng ${round} nonce ${nonce}]`;
}

/** The one shape intec parses out of an agent reply, so a conversation never has to be guessed. */
function reviewMailProtocol(nonce: string | undefined): string {
  return [
    ...(nonce
      ? [`Nonce của lượt này là ${nonce}. Mỗi khối mail phải mang nonce="${nonce}" (thay cho <nonce>).`]
      : []),
    'Cách trả lời (bắt buộc): mỗi lượt bạn phải kết thúc bằng đúng MỘT khối mail cho intec, không thêm khối thứ hai:',
    '',
    REVIEW_MAIL_SHAPE,
    'Tóm tắt ≤1000 ký tự: điểm chặn, kèm file/dòng.',
    REVIEW_MAIL_CLOSE,
    '',
    '- kind="findings": còn điểm phải sửa; blocking là số điểm chặn (0 nếu không còn điểm chặn).',
    '- kind="verdict": kết luận cuối; nội dung bắt đầu bằng "pass" hoặc "fail".',
    'Chỉ một khối mỗi lượt, rồi dừng và chờ tin tiếp theo của intec. Không tự sửa file.',
  ].join('\n');
}

/** The instruction line that tells a party which nonce its next block has to carry. */
function nonceNote(nonce: string): string {
  return `Nonce của lượt này là ${nonce}: khối trả lời phải mang nonce="${nonce}".`;
}

const REVIEW_ONLY_NOTE = [
  'Bạn là reviewer thứ hai trong CÙNG worktree với worker. Chế độ chỉ đọc:',
  '- KHÔNG sửa, tạo hay xoá file; KHÔNG commit, push, đổi branch, không cài dependency.',
  '- Được đọc code, đọc git log/diff, chạy build/test chỉ đọc nếu cần.',
  '- Chỉ đọc trong repo: src/, tests/, plans/ và docs/; KHÔNG ls/cat/grep trong node_modules, dist,',
  '  build, .next hay coverage — guard của pi chặn những đường dẫn đó và làm hỏng cả lượt.',
  '- Cần API của một dependency thì dùng git diff / git show, hoặc đọc file trong src/,',
  '  không mở node_modules.',
  '- Không hỏi lại người: nếu thiếu thông tin, ghi vào findings.',
].join('\n');

/** Only the lead lines of the diff are quoted: the reviewer reads the rest itself. */
export function buildReviewPrompt(
  item: TodoItem,
  config: ResolvedReview,
  nonce?: string,
  attempt?: number,
): string {
  // The marker lets each session state its role from its own prompt text, without guessing.
  const role = attempt === undefined
    ? '[intec role=reviewer]'
    : `[intec role=reviewer todo=${item.id} attempt=${attempt}]`;
  // A resumed attempt gets the earlier findings, clearly labelled as history, never as a conclusion.
  const history = attempt !== undefined && attempt > 1 ? reviewHistorySection(item.review?.messages ?? []) : '';
  return [
    '/ak-cook', '',
    role, '',
    ...(nonce ? [reviewMarker(1, nonce), ''] : []),
    REVIEW_ONLY_NOTE, '',
    `Review thay đổi của worker cho todo #${item.id} (${item.name}).`,
    `Worktree: ${item.worktreePath ?? '(không có)'}`,
    `Branch của worker: ${item.branch ?? '(không rõ)'}`,
    'Đọc diff bằng: git fetch origin && git diff origin/dev...HEAD (đổi base nếu brief nói khác).',
    'Đọc thêm handoff/báo cáo trong plans/reports/ và brief gốc dưới đây.',
    '',
    `Số vòng tối đa: ${config.rounds}.`,
    '',
    'Brief gốc:',
    item.brief.trim(),
    '',
    ...(history ? [history, ''] : []),
    reviewMailProtocol(nonce),
  ].join('\n');
}

/**
 * Earlier mail quoted into a resumed review prompt. The budget stays small on purpose: the head of
 * each mail is kept intact and only the body is cut, so the reviewer can tell what was already
 * reported without treating a blocked attempt as the current verdict. Old nonces are hidden, and
 * the live nonce is printed only after this section.
 */
export function reviewHistorySection(mails: readonly TodoMail[], budget = REVIEW_HISTORY_BUDGET): string {
  if (mails.length === 0) return '';
  const head = [
    'Lịch sử từ các attempt trước (attempt trước đã `blocked` — chỉ để đối chiếu ngữ cảnh, KHÔNG coi là kết luận hiện tại; hãy tự kiểm tra lại worktree).',
    'Không dùng lại nonce nào trong lịch sử: chỉ nonce của lượt hiện tại (in ở cuối prompt) mới hợp lệ.',
  ].join('\n');
  const entries: string[] = [];
  // The budget covers the whole section, header included; the head of each mail is never cut.
  // `used` mirrors the rendered length: header, blank line, then one newline before each entry.
  let used = head.length + 2;
  // Newest first, so a tight budget keeps what the resumed reviewer most needs to know.
  for (let i = mails.length - 1; i >= 0; i--) {
    const mail = mails[i];
    const blocking = mail.blocking === undefined ? '' : ` (blocking=${mail.blocking})`;
    const label = `${mail.at} ${mail.from} ${mail.kind}${blocking}: `;
    const body = mail.text.replace(/nonce\s*=\s*"[^"]*"/g, 'nonce="[…đã ẩn…]"').replace(/\s+/g, ' ').trim();
    const separator = entries.length > 0 ? 1 : 0;
    const room = budget - used - separator - label.length;
    // Not even this mail's header fits: skip it, so a header is never the part that is cut.
    if (room < 0) continue;
    const kept = body.length <= room ? body : `${body.slice(0, Math.max(0, room - 1))}…`;
    entries.push(`${label}${kept}`);
    used += separator + label.length + kept.length;
  }
  if (entries.length === 0) return head;
  return [head, '', ...entries.reverse()].join('\n');
}

/** Asked of the reviewer from round 2 on, and whenever an existing reviewer is reused. */
export function buildReviewRequest(item: TodoItem, config: ResolvedReview, round: number, nonce?: string): string {
  return [
    ...(nonce ? [reviewMarker(round, nonce), nonceNote(nonce)] : []),
    `[review vòng ${round}/${config.rounds}] Kiểm lại worktree ${item.worktreePath ?? ''} (git diff origin/dev...HEAD).`,
    'Trả lời bằng đúng một khối mail như hướng dẫn: findings (kèm blocking) hoặc verdict pass/fail.',
  ].join('\n');
}

/** Findings forwarded to the worker; the worker answers with one mail block of its own. */
export function buildWorkerRequest(mail: ParsedMail, round: number, rounds: number, nonce?: string): string {
  const blocking = mail.blocking === undefined ? '' : ` (${mail.blocking} điểm chặn)`;
  return [
    ...(nonce ? [reviewMarker(round, nonce), nonceNote(nonce)] : []),
    `[review vòng ${round}/${rounds}] Reviewer gửi ${mail.kind}${blocking}:`,
    mail.text,
    '',
    'Sửa ngay trong worktree này nếu cần (không đổi branch, không push), rồi trả lời bằng đúng MỘT khối:',
    `${REVIEW_MAIL_OPEN} nonce="<nonce>" kind="fix">`,
    'Đã sửa gì, hoặc vì sao không cần sửa.',
    REVIEW_MAIL_CLOSE,
    'Nếu không phải sửa gì, dùng kind="answer" thay cho kind="fix".',
  ].join('\n');
}

/** The worker's confirmation after the reviewer passed. */
export function buildWorkerAck(mail: ParsedMail, nonce?: string, round?: number): string {
  const head = nonce ? [nonceNote(nonce)] : [];
  if (nonce && round) head.unshift(reviewMarker(round, nonce));
  return [
    ...head,
    '[review kết luận] Reviewer đã verdict pass:',
    mail.text,
    '',
    'Xác nhận bằng đúng MỘT khối:',
    `${REVIEW_MAIL_OPEN} nonce="<nonce>" kind="answer">`,
    'Đồng ý với kết luận, không còn việc phải làm.',
    REVIEW_MAIL_CLOSE,
  ].join('\n');
}

export interface ParsedMail {
  kind: TodoMailKind;
  text: string;
  blocking?: number;
}

export interface ParseMailOptions {
  /** Accept only blocks carrying exactly this nonce; the live review passes its round nonce. */
  nonce?: string;
}

/**
 * Every mail block in the text, in order. A terminal repaints, so the same block can appear
 * more than once; callers take the last one. Without options every well-formed block matches,
 * which keeps mail already stored in the queue readable.
 */
export function parseMailBlocks(text: string, options: ParseMailOptions = {}): ParsedMail[] {
  const out: ParsedMail[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf(REVIEW_MAIL_OPEN, from);
    if (open < 0) break;
    const attrsEnd = text.indexOf('>', open);
    if (attrsEnd < 0) break;
    const close = text.indexOf(REVIEW_MAIL_CLOSE, attrsEnd);
    if (close < 0) break;
    const attrs = text.slice(open + REVIEW_MAIL_OPEN.length, attrsEnd);
    const body = text.slice(attrsEnd + 1, close).trim().slice(0, REVIEW_TEXT_MAX);
    from = close + REVIEW_MAIL_CLOSE.length;
    if (options.nonce !== undefined && /nonce\s*=\s*"([^"]*)"/.exec(attrs)?.[1] !== options.nonce) continue;
    const kind = /kind\s*=\s*"([a-z]+)"/.exec(attrs)?.[1] as TodoMailKind | undefined;
    if (!kind || !TODO_MAIL_KINDS.includes(kind) || !body) continue;
    const blocking = Number(/blocking\s*=\s*"(\d+)"/.exec(attrs)?.[1] ?? Number.NaN);
    out.push({ kind, text: body, ...(Number.isInteger(blocking) && blocking >= 0 ? { blocking } : {}) });
  }
  return out;
}

export function verdictPassed(mail: ParsedMail): boolean {
  return mail.kind === 'verdict' && /^pass\b/i.test(mail.text.trim());
}

/** Where one party's reply is read from, and how far that read already got. */
export interface ReviewTarget {
  sessionId: string | null;
  terminal: string | null;
  /** Needed to find pi's own session file for this party's worktree. */
  home: string;
  worktreePath: string | null;
  /** Next terminal line cursor; transcript reads ignore it. */
  cursor: number | null;
  /** Mail blocks already seen in the transcript, so an old reply is never a new answer. */
  seen: number;
  /** Party's session file chosen for this party; sticky, so a read never hops between sessions. */
  jsonl?: string | null;
  /** Text intec typed into this party's terminal, which identifies its session file. */
  text?: string | null;
  /** Every needle typed for this party, so its file stays identified after a round changes the text. */
  needles?: string[];
  /** Mail blocks already seen in that session file. */
  jsonlSeen?: number;
  /** Channel and source of the last read, recorded so `todo show` can name them. */
  via?: ReviewVia;
  source?: string | null;
}

interface MailRead {
  text: string;
  state: string | null;
  via: ReviewVia;
  /** Transcript session id, pi session file, or terminal handle the text came from. */
  source: string | null;
  cursor: number | null;
  /** JSONL only: message entries in the tail; a higher count than the last poll is real progress. */
  progress?: number;
  /** JSONL only: fingerprint of the newest real activity, which is what renews a wait. */
  progressKey?: string | null;
  /** JSONL only: every parsed entry, so the turn after the current prompt can be examined. */
  messages?: PiSessionMessage[];
}

/**
 * One Orca read that may exit non-zero on purpose: Orca answers `agent_no_transcript` with JSON on
 * stdout and status 1, so a throwing run must still hand back what it printed.
 */
function runTolerant(cmd: string, args: string[], run: OrcaRun): { status: number; stdout: string } {
  try {
    return { status: 0, stdout: run(cmd, args) };
  } catch (e) {
    const captured = (e as { stdout?: unknown }).stdout;
    const stdout = typeof captured === 'string' && captured.trim() ? captured : errorText(e);
    const status = Number((e as { status?: unknown }).status);
    return { status: Number.isInteger(status) ? status : 1, stdout };
  }
}

/** Orca's JSON, even when a wrapper prepended its own line to it. */
function parseOrcaJson(out: string, where: string): Record<string, unknown> {
  const raw = out.trim();
  const candidates = [raw, raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return asRecord(JSON.parse(candidate), where);
    } catch {
      // try the slice around the first and last brace
    }
  }
  throw new Error(`${where} is not JSON: ${shorten(raw.replace(/\s+/g, ' '), 200)}`);
}

/** `orca agent read`; null when Orca has no transcript for this agent (pi today). */
function readTranscriptMail(sessionId: string, cmd: string, run: OrcaRun): MailRead | null {
  const out = runTolerant(cmd, ['agent', 'read', sessionId, '--limit', String(REVIEW_TRANSCRIPT_LIMIT), '--json'], run);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseOrcaJson(out.stdout, 'orca agent read output');
  } catch (e) {
    throw new Error(`cannot read agent ${sessionId} with "${cmd} agent read" (exit ${out.status}): ${errorText(e)}`);
  }
  if (parsed.ok === false) {
    const code = obj(parsed.error).code;
    if (code === 'agent_no_transcript') return null;
    const label = typeof code === 'string' && code ? ` (${code})` : '';
    throw new Error(`cannot read agent ${sessionId}: ${errorMessageOf(parsed)}${label}`);
  }
  const result = obj(parsed.result);
  const entries = Array.isArray(result.entries) ? result.entries : [];
  const text = entries
    .map((entry) => obj(entry))
    .filter((entry) => entry.role === 'assistant')
    .map((entry) => (typeof entry.text === 'string' ? entry.text : ''))
    .filter(Boolean)
    .join('\n');
  return { text, state: typeof result.state === 'string' ? result.state : null, via: 'transcript', source: sessionId, cursor: null };
}

/** `orca terminal read --cursor`, which is the only readable channel for a pi terminal. */
function readTerminalMail(terminal: string, cursor: number | null, cmd: string, run: OrcaRun): MailRead {
  const args = ['terminal', 'read', '--terminal', terminal, '--limit', String(REVIEW_TERMINAL_ROWS)];
  if (cursor !== null) args.push('--cursor', String(cursor));
  args.push('--json');
  let out: string;
  try {
    out = run(cmd, args);
  } catch (e) {
    throw new Error(`cannot read terminal ${terminal}: ${errorText(e)}`);
  }
  const parsed = asRecord(JSON.parse(out), 'orca terminal read output');
  if (parsed.ok === false) throw new Error(`cannot read terminal ${terminal}: ${errorMessageOf(parsed)}`);
  const term = obj(obj(parsed.result).terminal);
  const tail = Array.isArray(term.tail) ? term.tail.filter((line): line is string => typeof line === 'string') : [];
  const next = typeof term.nextCursor === 'number' ? term.nextCursor : cursor;
  return { text: tail.join('\n'), state: null, via: 'terminal', source: terminal, cursor: next };
}

/**
 * The assistant turns of the worktree's pi session, which is the only readable channel for an agent
 * Orca has no transcript for. Null when no session file of this party is identified yet, so the
 * terminal stays the fallback instead of the other party's file being read by mistake.
 */
function readPiJsonlMail(target: ReviewTarget, peers: readonly ReviewTarget[] = []): MailRead | null {
  const read = readPiSessionMail(target.home, target.worktreePath, {
    sticky: target.jsonl ?? null,
    needles: target.needles ?? [],
    needle: target.text ? promptNeedle(target.text) : null,
    excludeFiles: peers.map((peer) => peer.jsonl ?? null).filter((file): file is string => Boolean(file)),
  });
  if (!read) return null;
  return {
    text: read.text,
    state: null,
    via: 'jsonl',
    source: read.file,
    cursor: null,
    progress: read.activityCount,
    progressKey: read.lastActivityKey,
    messages: read.messages,
  };
}

/**
 * A line of the text intec typed into one party, distinct from the text the other party receives:
 * the marker and nonce lines are shared, everything else is not. It tells the two sessions of one
 * worktree apart, so a worker's answer is never read as the reviewer's.
 */
function promptNeedle(text: string): string | null {
  const candidates: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === '/ak-cook' || trimmed.startsWith('[intec-review vòng')) continue;
    if (trimmed.startsWith('Nonce của lượt này')) continue;
    candidates.push(trimmed.slice(0, 80));
  }
  // The role/round line names the party or the round itself, so it outranks any other line.
  const named = candidates.find((line) => line.startsWith('[intec role=') || line.startsWith('[review '));
  return named ?? candidates[0] ?? null;
}

/** Records the text typed into a party and every needle it has carried, so its file stays pinned. */
export function noteTyped(target: ReviewTarget, text: string): void {
  target.text = text;
  const needle = promptNeedle(text);
  if (needle) target.needles = [...new Set([...(target.needles ?? []), needle])];
}

/**
 * One read, cheapest trustworthy channel first: the Orca transcript when it exists, then pi's own
 * session file, then the terminal screen. A channel that has nothing to show moves on instead of
 * failing, so a pi review needs neither a transcript nor a readable screen.
 */
function readReviewMail(
  target: ReviewTarget,
  cmd: string,
  run: OrcaRun,
  peers: readonly ReviewTarget[] = [],
): MailRead {
  if (target.sessionId) {
    const transcript = readTranscriptMail(target.sessionId, cmd, run);
    if (transcript) return transcript;
  }
  const jsonl = readPiJsonlMail(target, peers);
  if (jsonl) return jsonl;
  if (!target.terminal) throw new Error('no readable session file, no transcript and no terminal handle for this agent');
  return readTerminalMail(target.terminal, target.cursor, cmd, run);
}


export interface ReviewTurn {
  pollMs: number;
  /** Idle ceiling of one wait: real activity of the waiting party pushes it forward. */
  timeoutMs: number;
  /** The furthest that extension may go, so a busy turn still ends. */
  hardCapMs: number;
  sleep: (ms: number) => void;
  now: () => number;
  /** Nonce of this review run: only a block carrying it counts as an answer. */
  nonce: string;
}

/** Terminal text is the screen, so everything before the request intec typed is echo, not reply. */
function afterMarker(text: string, marker: string): string {
  const at = text.lastIndexOf(marker);
  if (at < 0) return text;
  const lineEnd = text.indexOf('\n', at);
  return lineEnd < 0 ? '' : text.slice(lineEnd + 1);
}

/** Colour and cursor control change on a repaint without new content; they never count. */
function stripAnsi(text: string): string {
  const esc = String.fromCharCode(27);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== esc) {
      out += text[i];
      continue;
    }
    i += 1;
    if (text[i] !== '[') continue;
    i += 1;
    while (i < text.length && !/[@-~]/.test(text[i])) i += 1;
  }
  return out;
}

/**
 * The set of lines on screen, order-insensitive: a repaint of the same lines is the same screen, so
 * it never renews the idle deadline the way a genuinely new line does.
 */
function terminalSignature(text: string): string {
  return [...new Set(stripAnsi(text).split('\n').map((line) => line.trim()).filter(Boolean))].sort().join('\n');
}

/**
 * The mail of one round: only a block carrying this run's nonce counts, so a repainted or
 * partially scrolled prompt can never pass for an answer.
 */
function roundMail(text: string, nonce: string): ParsedMail[] {
  return parseMailBlocks(text, { nonce });
}

/** Whether the turn after the prompt already wrote this run's block, whatever its kind. */
function mailAfterPrompt(turnText: string, nonce: string): boolean {
  return roundMail(turnText, nonce).length > 0;
}

/**
 * The protocol reminder typed into a terminal whose turn ended without a mail block. It names the
 * live nonce but keeps the block shape as a placeholder, so an echo of this line can never be
 * parsed as an answer.
 */
function protocolReminder(nonce: string): string {
  return [
    `[intec] Bạn đã kết thúc lượt mà thiếu khối mail. Nonce hợp lệ của lượt này là ${nonce}.`,
    'Trả lời lại ngay bằng đúng MỘT khối, thay <nonce> bằng nonce trên:',
    `<intec-mail nonce="<nonce>" kind="findings|verdict|fix|answer">tóm tắt</intec-mail>`,
    'verdict phải bắt đầu bằng pass hoặc fail. Không thêm khối thứ hai.',
  ].join('\n');
}

/**
 * The reminder typed into a terminal whose pi turn ended abnormally (a guard hook refusing a path,
 * a cancelled turn, a length cut). It names the live nonce and sends the reviewer past the guarded
 * paths, while the block shape stays a placeholder so an echo is never parsed as an answer.
 */
function abnormalStopReminder(nonce: string, reason: string, errorMessage: string | null): string {
  const detail = errorMessage ? `: ${shorten(errorMessage, 200)}` : '';
  return [
    `[intec] Lượt vừa rồi kết thúc bất thường (stopReason "${reason}"${detail}). Đây là lời nhắc làm tiếp, không phải kết luận.`,
    `Nonce hợp lệ của lượt này là ${nonce}.`,
    'Nếu guard của pi chặn một đường dẫn, bỏ qua đường dẫn đó: chỉ đọc src/, tests/, plans/, docs/;',
    'không ls/cat/grep trong node_modules, dist, build, .next, coverage.',
    'Cần API của dependency thì dùng git diff / git show, hoặc đọc file trong src/.',
    'Trả lời lại ngay bằng đúng MỘT khối, thay <nonce> bằng nonce trên:',
    `<intec-mail nonce="<nonce>" kind="findings|verdict|fix|answer">tóm tắt</intec-mail>`,
    'verdict phải bắt đầu bằng pass hoặc fail. Không thêm khối thứ hai.',
  ].join('\n');
}

/** Blocks not consumed by an earlier poll; a terminal read is a screen, so it has none. */
function freshBlocks(target: ReviewTarget, read: MailRead, blocks: ParsedMail[]): ParsedMail[] {
  if (read.via === 'terminal') return blocks;
  if (read.via === 'jsonl') {
    if (target.jsonl !== read.source) {
      target.jsonl = read.source;
      target.jsonlSeen = 0;
    }
    const fresh = blocks.slice(target.jsonlSeen ?? 0);
    target.jsonlSeen = blocks.length;
    return fresh;
  }
  const fresh = blocks.slice(target.seen);
  target.seen = blocks.length;
  return fresh;
}

/**
 * Polls one agent until it prints a mail block. The wait is an idle timeout: only activity of this
 * party renews it, up to the turn's hard cap. A `pi` turn that ends with `stopReason: "stop"` and
 * no mail block is reminded of the protocol; an abnormal stop that names no retryable upstream
 * failure is reminded once more before it blocks, so a guard hook or a cancelled turn never costs
 * the whole review. Only a retryable provider failure waits on its own schedule, and its budget is
 * separate from the reminders.
 */
export function awaitReviewMail(
  item: TodoItem,
  target: ReviewTarget,
  who: string,
  turn: ReviewTurn,
  cmd: string,
  run: OrcaRun,
  round: number,
  peers: readonly ReviewTarget[] = [],
): ParsedMail {
  const marker = reviewMarker(round, turn.nonce);
  const idleMs = turn.timeoutMs;
  const start = turn.now();
  const hardDeadline = start + turn.hardCapMs;
  let idleDeadline = start + idleMs;
  let progressSeen: number | null = null;
  let activitySeen: string | null = null;
  let screenSeen: string | null = null;
  let reminders = 0;
  let failures = 0;
  /** Upstream provider failures already waited out in this round. */
  let upstreamRetries = 0;
  const idleError = (): Error => new Error(
    `${who} of todo #${item.id} sent no review mail block with nonce ${turn.nonce} and showed no activity within`
    + ` ${Math.round(idleMs / 1000)}s (terminal ${target.terminal ?? 'none'}, round ${round})`,
  );
  const hardCapError = (): Error => new Error(
    `${who} of todo #${item.id} kept working until the hard cap ${Math.round(turn.hardCapMs / 1000)}s`
    + ` without a usable review mail (nonce ${turn.nonce}, round ${round})`,
  );
  /** A hard cap only has its own message when it is a real ceiling above the idle timeout. */
  const deadlineReached = (): Error | null => {
    const at = turn.now();
    if (turn.hardCapMs > idleMs && at >= hardDeadline) return hardCapError();
    return at >= idleDeadline ? idleError() : null;
  };
  for (;;) {
    let read: MailRead;
    try {
      read = readReviewMail(target, cmd, run, peers);
    } catch (e) {
      // A rotating file or a busy CLI is transient; only a run of failures is a blocked reason.
      failures += 1;
      if (failures >= REVIEW_READ_RETRIES) {
        throw new Error(`${who} of todo #${item.id} could not be read ${failures} times in a row: ${errorText(e)}`);
      }
      turn.sleep(turn.pollMs);
      const expired = deadlineReached();
      if (expired) throw expired;
      continue;
    }
    failures = 0;
    target.cursor = read.cursor;
    target.via = read.via;
    target.source = read.source;
    const body = read.via === 'terminal' ? afterMarker(read.text, marker) : read.text;
    const blocks = roundMail(body, turn.nonce);
    const busy = read.via === 'transcript' && read.state === 'working';
    if (!busy) {
      const fresh = freshBlocks(target, read, blocks);
      if (fresh.length) return fresh[fresh.length - 1];
    }

    // Only this party's own activity renews its wait; a long tool-run or a new message counts.
    let progressed = false;
    if (read.via === 'jsonl') {
      if (read.progressKey === undefined) {
        // A read that does not report a fingerprint falls back to the entry count of the tail.
        const count = read.progress ?? 0;
        if (progressSeen === null || count < progressSeen) progressSeen = count;
        else if (count > progressSeen) {
          progressSeen = count;
          progressed = true;
        }
      } else {
        // A fingerprint of the newest real activity: appending a summary or a draft does not
        // renew the wait, and the count no longer has to fit in one tail window.
        const key = read.progressKey;
        if (key === null) {
          // A rotated or truncated file has no activity to compare against; wait again from zero.
          activitySeen = null;
        } else if (activitySeen === null) {
          activitySeen = key;
        } else if (key !== activitySeen) {
          activitySeen = key;
          progressed = true;
        }
      }
    } else if (read.via === 'transcript') {
      progressed = read.state === 'working';
    } else {
      const screen = terminalSignature(body);
      if (screenSeen !== null && screen !== screenSeen) progressed = true;
      screenSeen = screen;
    }
    if (progressed) idleDeadline = Math.min(turn.now() + idleMs, hardDeadline);

    // A pi turn can end without the block: tell it so, instead of waiting out the whole idle window.
    if (read.via === 'jsonl' && read.messages) {
      const turnState = piTurnAfter(read.messages, marker);
      if (turnState && turnState.role === 'assistant') {
        const reason = turnState.stopReason;
        if (reason === 'aborted' || reason === 'error' || reason === 'length') {
          const failure = upstreamFailure(turnState.errorMessage);
          const detail = turnState.errorMessage ? `: ${shorten(turnState.errorMessage, REVIEW_ERROR_MAX)}` : '';
          const stopError = (suffix: string): Error => new Error(
            `${who} of todo #${item.id} ended its turn with stopReason "${reason}" before answering${detail}`
            + ` (nonce ${turn.nonce}, round ${round}${suffix})`,
          );
          // A provider hiccup (502/429/socket reset) is not a wrong answer: wait it out, up to the
          // cap, so a review does not end at the first transient failure of one upstream.
          if (failure?.retryable) {
            if (upstreamRetries < REVIEW_UPSTREAM_RETRIES) {
              upstreamRetries += 1;
              // The wait belongs to the provider, not to the turn's own idle budget: extend the idle
              // deadline so the retry is not read as an idle party, and keep the hard cap as it is.
              turn.sleep(upstreamRetryDelayMs(failure.retryAfterSeconds, upstreamRetries));
              idleDeadline = turn.now() + idleMs;
              continue;
            }
            throw stopError('');
          }
          // A guard hook, a cancelled turn or a length cut is not a wrong answer: remind it how to
          // continue, on the same budget the missing-mail reminder uses, and only block after that.
          if (reminders < REVIEW_PROTOCOL_REMINDERS && target.terminal) {
            reminders += 1;
            try {
              typeInto(
                item, target.terminal, abnormalStopReminder(turn.nonce, reason, turnState.errorMessage),
                cmd, run, 'the restart reminder',
              );
            } catch {
              throw new Error(`${who} of todo #${item.id} closed its terminal before answering (nonce ${turn.nonce}, round ${round})`);
            }
            idleDeadline = Math.min(turn.now() + idleMs, hardDeadline);
            turn.sleep(turn.pollMs);
            continue;
          }
          throw stopError(`, after ${reminders} reminder(s)`);
        }
        if (reason === 'stop' && !mailAfterPrompt(turnState.text, turn.nonce)) {
          // The file can be a poll behind the screen: read once more before deciding.
          try {
            const again = readReviewMail(target, cmd, run, peers);
            target.cursor = again.cursor;
            target.via = again.via;
            target.source = again.source;
            const againBody = again.via === 'terminal' ? afterMarker(again.text, marker) : again.text;
            const againBusy = again.via === 'transcript' && again.state === 'working';
            const againFresh = againBusy ? [] : freshBlocks(target, again, roundMail(againBody, turn.nonce));
            if (againFresh.length) return againFresh[againFresh.length - 1];
          } catch {
            // A failing re-read changes nothing: the reminder below is still the right next step.
          }
          if (reminders >= REVIEW_PROTOCOL_REMINDERS) {
            throw new Error(
              `${who} of todo #${item.id} ended its turn without <intec-mail> after ${REVIEW_PROTOCOL_REMINDERS} reminders`
              + ` (nonce ${turn.nonce}, round ${round})`,
            );
          }
          reminders += 1;
          if (!target.terminal) {
            throw new Error(`${who} of todo #${item.id} has no terminal to remind (nonce ${turn.nonce}, round ${round})`);
          }
          try {
            typeInto(item, target.terminal, protocolReminder(turn.nonce), cmd, run, 'the protocol reminder');
          } catch {
            throw new Error(`${who} of todo #${item.id} closed its terminal before answering (nonce ${turn.nonce}, round ${round})`);
          }
          idleDeadline = Math.min(turn.now() + idleMs, hardDeadline);
        }
      }
    }

    const expired = deadlineReached();
    if (expired) throw expired;
    turn.sleep(turn.pollMs);
  }
}

/**
 * How long one upstream retry waits: the provider's own `retry_after` when it names one, else a
 * doubling backoff. Neither may run past the two-minute cap, so a stuck provider cannot park a
 * review for ten minutes inside one round.
 */
function upstreamRetryDelayMs(retryAfterSeconds: number | null, retry: number): number {
  const requested = retryAfterSeconds === null ? 0 : retryAfterSeconds * 1000;
  const backoff = REVIEW_UPSTREAM_RETRY_BASE_MS * 2 ** Math.max(0, retry - 1);
  return Math.min(Math.max(requested, backoff), REVIEW_UPSTREAM_RETRY_CAP_MS);
}

export function liveHandles(item: TodoItem, cmd: string, run: OrcaRun): string[] {
  return liveTerminals(item, cmd, run)
    .map((row) => (typeof row.handle === 'string' ? row.handle : null))
    .filter((handle): handle is string => Boolean(handle));
}

/** The single live terminal of a party; a second candidate is reported instead of guessed. */
export function partyTerminal(item: TodoItem, exclude: string | null, cmd: string, run: OrcaRun, role: string): string {
  const skip = new Set([...reviewerHandles(item), ...(exclude ? [exclude] : [])]);
  const live = liveTerminals(item, cmd, run).filter((row) => !skip.has(row.handle as string));
  const own = live.filter((row) => row.agentIdentity === item.agent);
  if (own.length === 1) return own[0].handle as string;
  if (own.length === 0 && live.length === 1) return live[0].handle as string;
  const count = own.length || live.length;
  throw new Error(live.length === 0
    ? `todo #${item.id}: no live terminal for the ${role} in ${item.worktreePath}; open the worktree in Orca first`
    : `todo #${item.id}: ${count} terminals could be the ${role}; close the extra ones, then review again`);
}

/**
 * Best-effort close of the reviewer terminals an earlier attempt left behind: one worktree holding
 * several reviewers makes the worker itself ambiguous, and a closed one never answers again.
 */
export function closeReviewerTerminals(
  item: TodoItem,
  handles: readonly string[],
  cmd: string,
  run: OrcaRun,
  log: (line: string) => void,
): void {
  for (const handle of handles) {
    try {
      const out = run(cmd, ['terminal', 'close', '--terminal', handle, '--json']);
      const parsed = out.trim() ? asRecord(JSON.parse(out), 'orca terminal close output') : {};
      if (parsed.ok === false) throw new Error(errorMessageOf(parsed));
    } catch (e) {
      // A terminal that is already gone is fine; the exclusion list still keeps it out of the way.
      log(`todo #${item.id}: không đóng được terminal reviewer ${handle} (attempt trước): ${errorText(e)}`);
    }
  }
}

/** The channel the last review reply was read on, or null when the queue never recorded one. */
export function reviewReadChannel(item: TodoItem): ReviewChannel | null {
  const channel = item.reviewChannel;
  if (!channel || !REVIEW_VIAS.includes(channel.via)) return null;
  return { via: channel.via, source: channel.source ?? null };
}

/** Human label for a review state; `queued` reads as waiting, the rest keep their name. */
export function reviewStateLabel(state: ReviewState): string {
  return state === 'queued' ? 'Chờ review' : state;
}

/** The tree `intec todo show` prints: the todo line, its worktree, models, notify, then the mail. */
export function todoShowLines(
  item: TodoItem,
  queue?: Pick<TodoQueue, 'defaults'>,
  registry?: ProjectRegistry | null,
): string[] {
  const branch = item.branch ? `  branch ${item.branch}` : '';
  const lines = [
    `#${item.id}  ${item.name}  ${item.state}${branch}`,
    `     worktree ${item.worktreePath ?? '-'}`,
  ];
  // The models this todo would run with right now, not a snapshot taken when it was queued.
  const defaults = queue ?? {};
  const worker = resolveRunner(registry, item, defaults);
  const reviewer = resolveReviewer(registry, item, defaults);
  const effortOf = (value: string | null): string => (value ? ` effort ${value}` : '');
  lines.push(`     model   runner ${worker.model ?? '(chưa cấu hình)'}${effortOf(worker.effort)}`
    + `  ·  reviewer ${reviewer.model ?? '(chưa cấu hình)'}${effortOf(reviewer.effort)}`);
  if (item.verify) {
    const slot = item.verifySlot === undefined ? '' : `  slot ${item.verifySlot}`;
    const why = item.verify.reason ? `  — ${shorten(item.verify.reason, 120)}` : '';
    lines.push(`     verify  ${item.verify.state}${slot}${why}`);
    if (item.verify.log) lines.push(`        log ${item.verify.log}`);
    if (item.verifyOut) {
      const verdict = path.join(item.verifyOut, 'verdict.md');
      if (fs.existsSync(verdict)) lines.push(`        verdict ${verdict}`);
    }
  }
  if (item.notifyThread) lines.push(notifyShowLine(item, queue));
  if (item.pendingSend) {
    const why = item.pendingSend.reason ? ` — ${shorten(item.pendingSend.reason, 120)}` : '';
    lines.push(`     send    chờ slot từ ${item.pendingSend.at}${why}`);
    lines.push(`        ↳ ${shorten(item.pendingSend.text, 160)}`);
  }
  const review = item.review;
  if (!review) {
    lines.push('     review: -');
    return lines;
  }
  const resolved = resolveReview(item, defaults, registry);
  const who = ` · reviewer ${resolved.agent}${resolved.model ? `/${resolved.model}` : ''}`;
  const attempt = `attempt ${review.attempt}`;
  lines.push(`     └─ review  ${reviewStateLabel(review.state)}  (${attempt}, ${review.round} lượt${who})`);
  if (review.logPath) {
    const seen = review.lastSeenAt ? `  ·  seen ${review.lastSeenAt.slice(11, 19)}` : '';
    lines.push(`        log ${review.logPath}${review.pid === undefined ? '' : `  ·  pid ${review.pid}`}${seen}`);
  }
  const timeout = resolveTurnTimeoutSeconds(item, queue);
  const channel = reviewReadChannel(item);
  if (channel) {
    const source = channel.source ? `:${channel.source}` : ':';
    lines.push(`        ↳ đọc ${channel.via}${source}  ·  trần ${timeout}s/lượt`);
  } else {
    // A record written before the channel was kept has no honest answer, so none is invented.
    lines.push(`        ↳ đọc chưa ghi (thử transcript → jsonl → terminal)  ·  trần ${timeout}s/lượt`);
  }
  for (const mail of review.messages) {
    const time = new Date(mail.at).toTimeString().slice(0, 5);
    const blocking = mail.blocking === undefined ? '' : `${mail.blocking} blocking: `;
    lines.push(`        ${time} ${mail.from.padEnd(9)}${mail.kind.padEnd(9)}${blocking}${shorten(mail.text, 120)}`);
  }
  if (review.error) lines.push(`        ✗ ${review.error}`);
  if (review.state === 'queued') lines.push('        ⇒ chờ tiến trình review nền chạy');
  if (review.state === 'running') lines.push('        ⇒ reviewer đang chạy trong worktree của worker');
  if (review.state === 'agreed') lines.push('        ⇒ reviewer pass + worker xác nhận');
  if (review.state === 'blocked') lines.push('        ⇒ dừng: chạm trần vòng hoặc lỗi, cần người xem');
  return lines;
}

/** One line: where the reports go, how many tries failed, and whether the queue gave up. */
function notifyShowLine(item: TodoItem, queue?: Pick<TodoQueue, 'defaults'>): string {
  const attempts = item.notifyAttempts ?? 0;
  const max = queue ? resolveNotifyMaxAttempts(queue) : NOTIFY_DEFAULT_MAX_ATTEMPTS;
  const parts = [`thread ${item.notifyThread}`, `${attempts}/${max} lần thử`];
  if (item.notifyError) parts.push(`lỗi cuối: ${shorten(item.notifyError, 120)}`);
  if (item.notifyGaveUp) parts.push(`đã bỏ báo chat ${item.notifyGaveUp}`);
  return `     notify  ${parts.join(' · ')}`;
}

export interface ReviewBundleSummary {
  enabled: boolean;
  state: string;
  attempt: number;
  rounds: number;
  summary: string;
}

/** Compact single-line summary of cross-review outcome for EvidenceBundle (WP-1.4). */
export function summarizeReviewForBundle(review: TodoReview | undefined, enabled: boolean): ReviewBundleSummary {
  if (!enabled) {
    return {
      enabled: false,
      state: review?.state ?? 'off',
      attempt: review?.attempt ?? 0,
      rounds: review?.round ?? 0,
      summary: 'Review disabled',
    };
  }
  const state = review?.state ?? 'idle';
  const attempt = review?.attempt ?? 0;
  const rounds = review?.round ?? 0;
  const mailCount = review?.messages.length ?? 0;
  const summary = state === 'agreed'
    ? `Agreed in ${rounds} round(s), attempt ${attempt} (${mailCount} mail)`
    : `${state} at round ${rounds}, attempt ${attempt}`;
  return { enabled: true, state, attempt, rounds, summary };
}
