import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newestPiSessionFile, piSessionDir, piSessionDirName, piSessionsRoot } from '../src/pi-session.js';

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

/** The directory pi would use for a worktree, created under the temp home. */
function sessionDir(worktreePath: string): string {
  const dir = path.join(piSessionsRoot(home), piSessionDirName(worktreePath));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('pi session path', () => {
  it('maps a worktree path to the directory name pi uses', () => {
    expect(piSessionDirName('/home/dev/orca/workspaces/sample-app/cb39-master-agent-popup'))
      .toBe('--home-dev-orca-workspaces-sample-app-cb39-master-agent-popup--');
    expect(piSessionDirName('/a-b/c.d/E')).toBe('--a-b-c.d-E--');
    expect(piSessionDirName('/home/dev/orca/workspaces/intec-kit/web-ax/'))
      .toBe('--home-dev-orca-workspaces-intec-kit-web-ax--');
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

});
