/** Vietnamese relative time for "cập nhật x giây trước" and the last-activity column. */

export function secondsSince(iso: string | null | undefined, now = Date.now()): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.round((now - at) / 1000));
}

export function relative(iso: string | null | undefined, now = Date.now()): string {
  const seconds = secondsSince(iso, now);
  if (seconds === null) return 'chưa có';
  if (seconds < 5) return 'vừa xong';
  if (seconds < 60) return `${seconds} giây trước`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} phút trước`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} giờ trước`;
  const days = Math.round(hours / 24);
  return `${days} ngày trước`;
}

export function compactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined) return '-';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(value);
}

export function contextLabel(tokens: { used: number; contextWindow: number } | null): string | null {
  if (!tokens || tokens.contextWindow <= 0) return null;
  const percent = Math.min(100, Math.round((tokens.used / tokens.contextWindow) * 100));
  return `${compactTokens(tokens.used)} / ${compactTokens(tokens.contextWindow)} (${percent}%)`;
}

export function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  return Promise.reject(new Error('clipboard không khả dụng'));
}