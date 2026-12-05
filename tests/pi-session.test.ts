import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findPiSessionFile, newestPiSessionFile, piAssistantText, piSessionDir, piSessionDirName, piSessionFile,
  piSessionHasText, piSessionMessages, piSessionSnapshot, piSessionsRoot, piTurnAfter,
  readPiSessionMail, upstreamFailure,
} from '../src/pi-session.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-pi-session-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** One pi JSONL line: an assistant turn whose text parts are the reply. */
function assistant(text: string, extra: unknown[] = [], stopReason?: string): string {
  return JSON.stringify({
    type: 'message',
    id: 'x',
    message: {
      role: 'assistant',
      stopReason,
      content: [{ type: 'thinking', thinking: 'draft' }, ...extra, { type: 'text', text }],
    },
  });
}

const user = (text: string): string => JSON.stringify({ type: 'message', message: { role: 'user', content: text } });
const userParts = (text: string): string => JSON.stringify({
  type: 'message', message: { role: 'user', content: [{ type: 'text', text }] },
});
const tool = (text: string): string => JSON.stringify({ type: 'message', message: { role: 'toolResult', content: text } });
/** The advisor summary pi writes as a non-message line; it must never count as a turn. */
const custom = (text: string): string => JSON.stringify({ type: 'custom_message', customType: 'summary', content: text });
/** An assistant turn with no text part: a thinking-only entry is not progress and carries no mail. */
const thinkingOnly = (): string => JSON.stringify({
  type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'thinking', thinking: 'draft' }] },
});

/** The directory pi would use for a worktree, created under the temp home. */
function sessionDir(worktreePath: string): string {
  const dir = path.join(piSessionsRoot(home), piSessionDirName(worktreePath));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('pi session path', () => {
  it('maps a worktree path to the directory name pi uses', () => {
    expect(piSessionDirName('/home/vif/orca/workspaces/ChatbotX/cb39-master-agent-popup'))
      .toBe('--home-vif-orca-workspaces-ChatbotX-cb39-master-agent-popup--');
    expect(piSessionDirName('/a-b/c.d/E')).toBe('--a-b-c.d-E--');
    expect(piSessionDirName('/home/vif/orca/workspaces/intec-kit/web-ax/'))
      .toBe('--home-vif-orca-workspaces-intec-kit-web-ax--');
    expect(piSessionDirName('/one/two/three/four/five/six')).toBe('--one-two-three-four-five-six--');
    expect(piSessionDirName('/')).toBe('----');
  });

  it('returns null when pi never ran in that worktree, and the directory when it did', () => {
    expect(piSessionDir(home, '/nope/missing')).toBeNull();
    expect(piSessionDir(home, null)).toBeNull();
    expect(piSessionDir(home, '   ')).toBeNull();
    const worktree = '/w/job-1';
    const dir = sessionDir(worktree);
    expect(piSessionDir(home, worktree)).toBe(dir);
  });

  it('picks the newest jsonl file and ignores everything else in the directory', () => {
    const dir = sessionDir('/w/job-1');
    const older = path.join(dir, '2026-12-03T09-00-00-000Z_aaa.jsonl');
    const newer = path.join(dir, '2026-12-03T10-00-00-000Z_bbb.jsonl');
    fs.writeFileSync(older, `${assistant('old')}\n`);
    fs.writeFileSync(newer, `${assistant('new')}\n`);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored\n');
    fs.utimesSync(older, new Date('2026-12-03T09:00:00Z'), new Date('2026-12-03T09:00:00Z'));
    fs.utimesSync(newer, new Date('2026-12-03T10:00:00Z'), new Date('2026-12-03T10:00:00Z'));
    expect(newestPiSessionFile(dir)).toBe(newer);
    expect(newestPiSessionFile(path.join(home, 'missing-dir'))).toBeNull();
  });

  it('keeps the sticky session file while it exists', () => {
    const worktree = '/w/job-1';
    const dir = sessionDir(worktree);
    const first = path.join(dir, 'a.jsonl');
    const second = path.join(dir, 'b.jsonl');
    fs.writeFileSync(first, '');
    fs.writeFileSync(second, '');
    fs.utimesSync(first, new Date('2026-12-03T12:00:00Z'), new Date('2026-12-03T12:00:00Z'));
    fs.utimesSync(second, new Date('2026-12-03T09:00:00Z'), new Date('2026-12-03T09:00:00Z'));
    expect(piSessionFile(home, worktree, first)).toBe(first);
    fs.rmSync(first);
    expect(piSessionFile(home, worktree, first)).toBe(second);
  });
});

describe('pi session parser', () => {
  it('keeps only assistant text, in order, and survives broken lines', () => {
    const file = path.join(home, 'session.jsonl');
    const lines = [
      user('hãy review giúp'),
      assistant('lượt một', [{ type: 'text', text: 'phần hai' }]),
      tool('kết quả tool'),
      '{"type":"message","message":{"role":"assistant","content":[{"type":"tex',
      '{not json at all',
      assistant('lượt cuối'),
      '{"type":"message","message":{"role":"assistant","content":[{"type":"te',
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    expect(piAssistantText(file)).toBe('phần hai\nlượt một\nlượt cuối');
  });

  it('reads only the tail of a long session', () => {
    const file = path.join(home, 'long.jsonl');
    const filler = Array.from({ length: 40 }, () => assistant('x'.repeat(200)));
    fs.writeFileSync(file, `${filler.join('\n')}\n${assistant('đuôi')}\n`);
    expect(piAssistantText(file, { maxLines: 3 })).toContain('đuôi');
    expect(piAssistantText(file, { maxLines: 3 })).not.toContain(`${'x'.repeat(200)}\n${'x'.repeat(200)}`);
    const tail = piAssistantText(file, { maxBytes: 400 });
    expect(tail).toContain('đuôi');
    expect(tail.length).toBeLessThan(1000);
  });

  it('returns an empty text for a missing file instead of throwing', () => {
    expect(piAssistantText(path.join(home, 'gone.jsonl'))).toBe('');
  });
});

describe('pi session mail', () => {
  const reply = '<intec-mail nonce="0123456789abcdef" kind="verdict">\npass\n</intec-mail>';

  it('never reads a sibling worktree session as this worktree reply', () => {
    const other = sessionDir('/w/other-job');
    fs.writeFileSync(path.join(other, 's.jsonl'), `${assistant(reply)}\n`);
    expect(readPiSessionMail(home, '/w/job-1')).toBeNull();
    expect(readPiSessionMail(home, null)).toBeNull();
  });

  it('picks the session that carries the text intec typed, not the newest one', () => {
    const dir = sessionDir('/w/job-1');
    const worker = path.join(dir, 'worker.jsonl');
    const reviewer = path.join(dir, 'reviewer.jsonl');
    fs.writeFileSync(worker, `${user('Reviewer gửi findings (2 điểm chặn):')}\n${assistant('<intec-mail nonce="0123456789abcdef" kind="fix">\nđã sửa\n</intec-mail>')}\n`);
    fs.writeFileSync(reviewer, `${user('Bạn là reviewer thứ hai trong CÙNG worktree với worker.')}\n${assistant('<intec-mail nonce="0123456789abcdef" kind="findings">\nthiếu test\n</intec-mail>')}\n`);
    fs.utimesSync(reviewer, new Date('2026-12-03T09:00:00Z'), new Date('2026-12-03T09:00:00Z'));
    fs.utimesSync(worker, new Date('2026-12-03T11:00:00Z'), new Date('2026-12-03T11:00:00Z'));

    // Two sessions with nothing to tell them apart: no file is guessed.
    expect(readPiSessionMail(home, '/w/job-1')).toBeNull();
    // The needle finds the reviewer's own session even though the worker wrote last.
    expect(readPiSessionMail(home, '/w/job-1', { needle: 'Bạn là reviewer thứ hai trong' })?.file).toBe(reviewer);
    expect(readPiSessionMail(home, '/w/job-1', { needle: 'Bạn là reviewer thứ hai trong' })?.text)
      .toContain('kind="findings"');
    // Nothing carries an unknown needle: no file is guessed, so the caller can wait.
    expect(readPiSessionMail(home, '/w/job-1', { needle: 'chưa từng được gõ' })).toBeNull();
  });

  it('matches a needle in a user entry written as a string or as text parts', () => {
    const dir = sessionDir('/w/parts');
    const plain = path.join(dir, 'plain.jsonl');
    const parts = path.join(dir, 'parts.jsonl');
    fs.writeFileSync(plain, `${user('Chạy /ak-cook cho todo 7')}\n`);
    fs.writeFileSync(parts, `${userParts('[intec role=reviewer todo=7 attempt=1]')}\n`);
    expect(piSessionHasText(plain, 'todo 7')).toBe(true);
    expect(piSessionHasText(parts, '[intec role=reviewer todo=7 attempt=1]')).toBe(true);
    // Wrapping inside the file is whitespace, not different text.
    expect(piSessionHasText(parts, '[intec role=reviewer   todo=7')).toBe(true);
  });

  it('never matches the needle in an assistant, tool result or custom line', () => {
    const dir = sessionDir('/w/noise');
    const file = path.join(dir, 'noise.jsonl');
    const lines = [
      assistant('[intec role=reviewer todo=9 attempt=1] được đọc lại bởi tool'),
      tool('[intec role=reviewer todo=9 attempt=1]'),
      custom('[intec role=reviewer todo=9 attempt=1]'),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    expect(piSessionHasText(file, '[intec role=reviewer todo=9 attempt=1]')).toBe(false);
    expect(findPiSessionFile(home, '/w/noise', { needle: '[intec role=reviewer todo=9 attempt=1]' })).toBeNull();
  });

  it('only uses the single session when the needle actually matches it', () => {
    const dir = sessionDir('/w/solo');
    const file = path.join(dir, 'only.jsonl');
    fs.writeFileSync(file, `${user('khác hoàn toàn')}\n${assistant('x')}\n`);
    // pi may still be starting: latching onto a file that does not carry the typing is wrong.
    expect(findPiSessionFile(home, '/w/solo', { needle: 'chưa được ghi' })).toBeNull();
    fs.appendFileSync(file, `${user('chưa được ghi trong lần chờ')}\n`);
    expect(findPiSessionFile(home, '/w/solo', { needle: 'chưa được ghi' })).toBe(file);
  });

  it('excludes the other party session symmetrically', () => {
    const dir = sessionDir('/w/job-1');
    const worker = path.join(dir, 'worker.jsonl');
    const reviewer = path.join(dir, 'reviewer.jsonl');
    // Both files carry both needles, as a reused prompt echo would.
    const both = `${user('[intec role=reviewer todo=1 attempt=1]')}\n${user('[review vòng 1/4] Reviewer gửi findings:')}\n`;
    fs.writeFileSync(worker, both);
    fs.writeFileSync(reviewer, both);
    fs.utimesSync(worker, new Date('2026-12-03T11:00:00Z'), new Date('2026-12-03T11:00:00Z'));
    fs.utimesSync(reviewer, new Date('2026-12-03T09:00:00Z'), new Date('2026-12-03T09:00:00Z'));
    expect(findPiSessionFile(home, '/w/job-1', {
      needles: ['[review vòng 1/4] Reviewer gửi findings:'], excludeFiles: [reviewer],
    })).toBe(worker);
    expect(findPiSessionFile(home, '/w/job-1', {
      needles: ['[review vòng 1/4] Reviewer gửi findings:'], excludeFiles: [worker],
    })).toBe(reviewer);
  });

  it('keeps the sticky file across rounds by any needle typed for that party', () => {
    const dir = sessionDir('/w/job-1');
    const worker = path.join(dir, 'worker.jsonl');
    const reviewer = path.join(dir, 'reviewer.jsonl');
    fs.writeFileSync(worker, `${user('[review vòng 1/4] Reviewer gửi findings:')}\n`);
    fs.writeFileSync(reviewer, `${user('[intec role=reviewer todo=1 attempt=1]')}\n`);
    fs.utimesSync(worker, new Date('2026-12-03T11:00:00Z'), new Date('2026-12-03T11:00:00Z'));
    fs.utimesSync(reviewer, new Date('2026-12-03T09:00:00Z'), new Date('2026-12-03T09:00:00Z'));
    const needles = ['[intec role=reviewer todo=1 attempt=1]', '[review vòng 1/4] Kiểm lại worktree'];
    // Round 2 types a new line, yet the file picked in round 1 stays.
    expect(findPiSessionFile(home, '/w/job-1', { sticky: reviewer, needles })).toBe(reviewer);
    // A sticky file that no longer exists is re-scanned, never trusted.
    fs.rmSync(reviewer);
    expect(findPiSessionFile(home, '/w/job-1', { sticky: reviewer, needles })).toBeNull();
  });

  it('never returns the other party file when its own session is larger than the tail', () => {
    const dir = sessionDir('/w/big');
    const worker = path.join(dir, 'worker.jsonl');
    const reviewer = path.join(dir, 'reviewer.jsonl');
    // The worker's needle only appears at the very top of a file the tail window cannot reach.
    const filler = Array.from({ length: 400 }, () => assistant(`noise ${'x'.repeat(6000)}`)).join('\n');
    fs.writeFileSync(worker, `${user('Reviewer gửi findings:')}\n${filler}\n`);
    fs.writeFileSync(reviewer, `${user('[intec role=reviewer todo=1 attempt=1]')}\n${assistant('đang review')}\n`);
    expect(fs.statSync(worker).size).toBeGreaterThan(2 * 1024 * 1024);
    const read = readPiSessionMail(home, '/w/big', { needles: ['Reviewer gửi findings:'] });
    // The oversized file cannot prove the needle from its tail, so it is never latched; the
    // reviewer's own file answers because it is the one carrying its needle.
    expect(read).toBeNull();
    expect(readPiSessionMail(home, '/w/big', { needles: ['[intec role=reviewer todo=1 attempt=1]'] })?.file)
      .toBe(reviewer);
  });

  it('returns the assistant text of the worktree session, plus the file it came from', () => {
    const dir = sessionDir('/w/job-1');
    const file = path.join(dir, 's.jsonl');
    fs.writeFileSync(file, `${assistant('<intec-mail nonce="<nonce>" kind="findings">\nví dụ của prompt\n</intec-mail>')}\n${user('gửi findings')}\n${assistant(reply)}\n`);
    const read = readPiSessionMail(home, '/w/job-1');
    expect(read?.file).toBe(file);
    expect(read?.text).toContain('kind="verdict"');
    // The prompt example stays in the text; the nonce filter of the review drops it.
    expect(read?.text).toContain('<nonce>');
  });
});

describe('pi session progress and turn anchoring', () => {
  it('counts only message entries of the roles a working turn writes', () => {
    const file = path.join(home, 'progress.jsonl');
    const lines = [
      JSON.stringify({ type: 'session', id: 's' }),
      custom('advisor summary'),
      user('một'),
      thinkingOnly(),
      assistant('hai', [], 'toolUse'),
      tool('kết quả'),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const snapshot = piSessionSnapshot(file);
    // session/custom lines are not turns; a thinking-only assistant still is one (it has a role).
    expect(snapshot.messageCount).toBe(4);
    expect(snapshot.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'toolResult']);
    expect(snapshot.messages.map((m) => m.stopReason)).toEqual([null, 'toolUse', 'toolUse', null]);
  });

  it('survives a torn JSON line at the start of the tail', () => {
    const file = path.join(home, 'torn.jsonl');
    fs.writeFileSync(file, `${'{"type":"message","message":{"role":"user","content":"cụt'.slice(0, 20)}\n${user('lành')}\n`);
    const messages = piSessionMessages(file);
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe('lành');
  });

  it('reads the turn after the newest prompt carrying the anchor, not an earlier stop', () => {
    const file = path.join(home, 'turn.jsonl');
    const marker = '[intec-review vòng 2 nonce 0123456789abcdef]';
    const lines = [
      user(`${marker} cũ`),
      assistant('lượt trước đã xong', [], 'stop'),
      user(`${marker} mới`),
      assistant('đang chạy tool', [], 'toolUse'),
      tool('tool xong'),
      assistant('đã xong lượt này', [], 'stop'),
      custom('advisor summary sau lượt'),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const turn = piTurnAfter(piSessionMessages(file), marker);
    expect(turn?.role).toBe('assistant');
    expect(turn?.stopReason).toBe('stop');
    expect(turn?.text).toContain('đã xong lượt này');
    expect(turn?.text).not.toContain('lượt trước đã xong');
  });

  it('reports no turn until the prompt is written, and none after a tool result', () => {
    const file = path.join(home, 'waiting.jsonl');
    const marker = '[intec-review vòng 1 nonce ffffffffffffffff]';
    fs.writeFileSync(file, `${user('prompt khác')}\n`);
    expect(piTurnAfter(piSessionMessages(file), marker)).toBeNull();
    fs.appendFileSync(file, `${user(marker)}\n${assistant('gọi tool', [], 'toolUse')}\n${tool('ok')}\n`);
    const turn = piTurnAfter(piSessionMessages(file), marker);
    expect(turn?.role).toBe('toolResult');
    expect(turn?.stopReason).toBeNull();
  });
});

describe('upstream failure classification', () => {
  it('exposes the provider error of a turn and reads its retry hints', () => {
    const file = path.join(home, 'error.jsonl');
    const marker = '[intec-review vòng 1 nonce 0123456789abcdef]';
    fs.writeFileSync(file, `${user(marker)}\n${JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: '502 {"retryable":true,"retry_after":60}',
        content: [],
      },
    })}\n`);
    const messages = piSessionMessages(file);
    expect(messages[0].errorMessage).toBeNull();
    expect(messages[1].errorMessage).toBe('502 {"retryable":true,"retry_after":60}');
    const turn = piTurnAfter(messages, marker);
    expect(turn?.stopReason).toBe('error');
    expect(turn?.errorMessage).toContain('retryable');
    expect(upstreamFailure(turn?.errorMessage)).toEqual({ retryable: true, retryAfterSeconds: 60, status: 502 });
  });

  it('classifies socket text and rate limits, and keeps a normal failure final', () => {
    expect(upstreamFailure('read ECONNRESET')).toEqual({ retryable: true, retryAfterSeconds: null, status: null });
    expect(upstreamFailure('AggregateError (ETIMEDOUT)')?.retryable).toBe(true);
    expect(upstreamFailure('429 rate limit exceeded')?.retryable).toBe(true);
    expect(upstreamFailure('HTTP 504')).toEqual({ retryable: true, retryAfterSeconds: null, status: 504 });
    expect(upstreamFailure('ENOENT: no such file or directory, open src/x.ts')).toEqual({
      retryable: false, retryAfterSeconds: null, status: null,
    });
    expect(upstreamFailure(null)).toBeNull();
    expect(upstreamFailure('   ')).toBeNull();
  });

  it('never throws on a malformed payload and ignores an unusable retry hint', () => {
    expect(upstreamFailure('502 {not json at all')).toEqual({ retryable: true, retryAfterSeconds: null, status: 502 });
    expect(upstreamFailure('503 {"retryable":true,"retry_after":"soon"}').retryAfterSeconds).toBeNull();
    expect(upstreamFailure('503 {"retryable":true,"retry_after":"45"}').retryAfterSeconds).toBe(45);
    expect(upstreamFailure('503 {"retryable":true,"retry_after":0}').retryAfterSeconds).toBeNull();
  });
});

describe('pi session activity fingerprint', () => {
  /** One message line with the entry id/timestamp pi normally writes beside it. */
  const entry = (
    body: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): string => JSON.stringify({ type: 'message', ...extra, message: body });
  const turn = (text: string, extra: Record<string, unknown>, stopReason = 'stop'): string =>
    entry({ role: 'assistant', stopReason, content: [{ type: 'text', text }] }, extra);
  /** An assistant entry holding only a thinking part: a draft, never activity. */
  const draft = (): string => entry({ role: 'assistant', content: [{ type: 'thinking', thinking: 'draft' }] });

  it('ignores a summary and a draft appended after the newest real activity', () => {
    const file = path.join(home, 'fingerprint.jsonl');
    fs.writeFileSync(file, `${turn('đọc xong diff', { id: 'a1', timestamp: '2026-12-04T00:00:00.000Z' })}\n`);
    const before = piSessionSnapshot(file);
    expect(before.lastActivityKey).not.toBeNull();
    expect(before.activityCount).toBe(1);
    fs.appendFileSync(file, `${custom('advisor summary')}\n${draft()}\n`);
    const after = piSessionSnapshot(file);
    // The count of real activity is the same, and so is the fingerprint of the newest one.
    expect(after.activityCount).toBe(1);
    expect(after.lastActivityKey).toBe(before.lastActivityKey);
  });

  it('moves the fingerprint when a genuinely new activity entry appears', () => {
    const file = path.join(home, 'fingerprint-move.jsonl');
    fs.writeFileSync(file, `${turn('gọi tool', { id: 'a1', timestamp: '2026-12-04T00:00:00.000Z' }, 'toolUse')}\n`);
    const before = piSessionSnapshot(file).lastActivityKey;
    fs.appendFileSync(file, `${entry({ role: 'toolResult', content: 'kết quả' }, { id: 'a2', timestamp: '2026-12-04T00:00:01.000Z' })}\n`);
    expect(piSessionSnapshot(file).lastActivityKey).not.toBe(before);
  });

  it('stays stable while the tail window slides, because the key never names a line index', () => {
    const file = path.join(home, 'fingerprint-window.jsonl');
    const lines = [
      entry({ role: 'user', content: 'một' }, { id: 'u1', timestamp: '2026-12-04T00:00:00.000Z' }),
      turn('hai', { id: 'a1', timestamp: '2026-12-04T00:00:01.000Z' }),
      entry({ role: 'toolResult', content: 'kết quả tool' }, { id: 't1', timestamp: '2026-12-04T00:00:02.000Z' }),
      turn('bốn', { id: 'a2', timestamp: '2026-12-04T00:00:03.000Z' }),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const before = piSessionSnapshot(file, { maxLines: 4 });
    // Appending noise pushes the oldest line out of a four-line window: a count would move, a
    // fingerprint of the newest activity must not.
    fs.appendFileSync(file, `${custom('summary')}\n${draft()}\n`);
    const after = piSessionSnapshot(file, { maxLines: 4 });
    expect(after.lastActivityKey).toBe(before.lastActivityKey);
    expect(after.activityCount).not.toBe(before.activityCount);
  });

  it('falls back to the activity count and the entry itself when pi wrote no id or timestamp', () => {
    const file = path.join(home, 'fingerprint-plain.jsonl');
    const plain = (role: string, text: string, stopReason?: string): string => JSON.stringify({
      type: 'message', message: { role, content: text, ...(stopReason ? { stopReason } : {}) },
    });
    fs.writeFileSync(file, `${plain('assistant', 'đang chạy tool', 'toolUse')}\n`);
    const before = piSessionSnapshot(file);
    expect(before.lastActivityKey).toContain('đang chạy tool');
    fs.appendFileSync(file, `${custom('summary')}\n${draft()}\n`);
    expect(piSessionSnapshot(file).lastActivityKey).toBe(before.lastActivityKey);
    fs.appendFileSync(file, `${plain('toolResult', 'xong')}\n`);
    expect(piSessionSnapshot(file).lastActivityKey).not.toBe(before.lastActivityKey);
  });

  it('reports no fingerprint at all when the tail holds no activity', () => {
    const file = path.join(home, 'fingerprint-empty.jsonl');
    fs.writeFileSync(file, `${custom('summary')}\n${draft()}\n`);
    const snapshot = piSessionSnapshot(file);
    expect(snapshot.activityCount).toBe(0);
    expect(snapshot.lastActivityKey).toBeNull();
    expect(piSessionSnapshot(path.join(home, 'missing.jsonl')).lastActivityKey).toBeNull();
  });
});
