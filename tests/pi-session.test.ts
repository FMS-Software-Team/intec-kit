import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  newestPiSessionFile, piAssistantText, piSessionDir, piSessionDirName, piSessionFile, piSessionsRoot,
  readPiSessionMail,
} from '../src/pi-session.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-pi-session-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** One pi JSONL line: an assistant turn whose text parts are the reply. */
function assistant(text: string, extra: unknown[] = []): string {
  return JSON.stringify({
    type: 'message',
    id: 'x',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'draft' }, ...extra, { type: 'text', text }] },
  });
}

const user = (text: string): string => JSON.stringify({ type: 'message', message: { role: 'user', content: text } });
const tool = (text: string): string => JSON.stringify({ type: 'message', message: { role: 'toolResult', content: text } });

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

    // Newest wins when nothing identifies the party.
    expect(readPiSessionMail(home, '/w/job-1')?.file).toBe(worker);
    // The needle finds the reviewer's own session even though the worker wrote last.
    expect(readPiSessionMail(home, '/w/job-1', { needle: 'Bạn là reviewer thứ hai trong' })?.file).toBe(reviewer);
    expect(readPiSessionMail(home, '/w/job-1', { needle: 'Bạn là reviewer thứ hai trong' })?.text)
      .toContain('kind="findings"');
    // Nothing carries an unknown needle: no file is guessed, so the caller can wait.
    expect(readPiSessionMail(home, '/w/job-1', { needle: 'chưa từng được gõ' })).toBeNull();
  });

  it('uses the only session of a worktree even when the typed text was stored differently', () => {
    const dir = sessionDir('/w/solo');
    const file = path.join(dir, 'only.jsonl');
    fs.writeFileSync(file, `${user('khác hoàn toàn')}\n${assistant('x')}\n`);
    expect(readPiSessionMail(home, '/w/solo', { needle: 'không có trong file' })?.file).toBe(file);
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
