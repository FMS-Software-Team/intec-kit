/**
 * The per-project button describes the toggle, not what the queue is doing right now:
 * "(đang chạy)" was read as "a worker is running here" even with 0/4 slots in use.
 */
export function projectPauseLabel(paused: boolean): string {
  return paused ? '(đã tạm dừng)' : '(cho chạy)';
}
