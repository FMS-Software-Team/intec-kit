import { describe, expect, it } from 'vitest';
import { projectPauseLabel } from '../web/src/lib/queue-labels.js';

describe('project pause label', () => {
  it('describes the toggle, not the activity', () => {
    expect(projectPauseLabel(false)).toBe('(cho chạy)');
    expect(projectPauseLabel(true)).toBe('(đã tạm dừng)');
  });

  it('never claims a worker is running', () => {
    expect(projectPauseLabel(false)).not.toContain('đang chạy');
  });
});
