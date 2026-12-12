import { describe, expect, it } from 'vitest';
import { filterSuggestions, isNoiseRepoPath, type SuggestionLike } from '../web/src/lib/projects-filter.js';

const rows: SuggestionLike[] = [
  { displayName: 'intec-kit', path: '/home/vif/tuan-vu/intec-kit' },
  { displayName: 'fms_sale', path: '/home/vif/orca/repos/fms-sale' },
  { displayName: 'eval-live-1', path: '/tmp/intec-eval-live-1' },
  { displayName: 'eval-live-2', path: '/tmp/intec-eval-live-2/' },
  { displayName: 'pi harness', path: '/home/vif/.pi' },
  { displayName: 'omp harness', path: '/home/vif/work/.omp/skills' },
];

describe('isNoiseRepoPath', () => {
  it('hides eval fixtures under /tmp', () => {
    expect(isNoiseRepoPath('/tmp')).toBe(true);
    expect(isNoiseRepoPath('/tmp/intec-eval-live-1')).toBe(true);
    expect(isNoiseRepoPath('/tmp/intec-eval-live-2/')).toBe(true);
  });

  it('hides the agent harness dotfolders', () => {
    expect(isNoiseRepoPath('/home/vif/.pi')).toBe(true);
    expect(isNoiseRepoPath('/home/vif/work/.omp/skills')).toBe(true);
  });

  it('keeps real repos, including names that only start with the same letters', () => {
    expect(isNoiseRepoPath('/home/vif/tuan-vu/intec-kit')).toBe(false);
    expect(isNoiseRepoPath('/home/vif/.pipelines/web')).toBe(false);
    expect(isNoiseRepoPath('/tmpfoo/repo')).toBe(false);
  });
});

describe('filterSuggestions', () => {
  it('hides noise by default and reports the honest total', () => {
    const result = filterSuggestions(rows);
    expect(result.visible.map((row) => row.displayName)).toEqual(['intec-kit', 'fms_sale']);
    expect(result.total).toBe(6);
    expect(result.hidden).toBe(4);
  });

  it('restores the hidden entries with showAll', () => {
    const result = filterSuggestions(rows, { showAll: true });
    expect(result.visible).toHaveLength(6);
    expect(result.hidden).toBe(0);
  });

  it('matches name and path case-insensitively, without resurrecting hidden entries', () => {
    expect(filterSuggestions(rows, { query: 'FMS' }).visible.map((row) => row.displayName)).toEqual(['fms_sale']);
    expect(filterSuggestions(rows, { query: 'orca/repos' }).visible.map((row) => row.displayName)).toEqual(['fms_sale']);
    // A /tmp fixture matches the query but stays hidden until "Hiện tất cả" is on.
    expect(filterSuggestions(rows, { query: 'eval-live' }).visible).toHaveLength(0);
    expect(filterSuggestions(rows, { query: 'eval-live', showAll: true }).visible).toHaveLength(2);
  });

  it('ignores surrounding whitespace in the query', () => {
    expect(filterSuggestions(rows, { query: '  intec  ' }).visible.map((row) => row.displayName)).toEqual(['intec-kit']);
  });
});
