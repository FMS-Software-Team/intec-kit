/**
 * Token cho MCP qua HTTP (`POST /mcp` của `intec web`). Chỉ lưu sha256 của token trong
 * ~/.config/intec/mcp-tokens.json (0600); token thật chỉ hiện đúng một lần lúc tạo.
 * Transport stdio (`intec mcp`) chạy cục bộ dưới quyền người dùng nên không cần token.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TOKEN_PREFIX = 'intec_mcp_';
export const MAX_LABEL_LENGTH = 60;

export interface McpTokenRecord {
  id: string;
  label: string;
  /** sha256 hex của token đầy đủ. */
  hash: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type McpTokenInfo = Omit<McpTokenRecord, 'hash'>;

export function tokensPath(home: string): string {
  return path.join(home, '.config', 'intec', 'mcp-tokens.json');
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function loadTokens(home: string): McpTokenRecord[] {
  const file = tokensPath(home);
  if (!fs.existsSync(file)) return [];
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const list = (parsed as { tokens?: unknown } | null)?.tokens;
  if (!Array.isArray(list)) throw new Error(`${file}: thiếu mảng "tokens"`);
  return list as McpTokenRecord[];
}

function saveTokens(home: string, tokens: McpTokenRecord[]): void {
  const file = tokensPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ tokens }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export function publicInfo(record: McpTokenRecord): McpTokenInfo {
  const { hash: _hash, ...info } = record;
  return info;
}

export function listTokens(home: string): McpTokenInfo[] {
  return loadTokens(home).map(publicInfo);
}

/** Tạo token mới. Giá trị `token` chỉ có ở kết quả này. */
export function createToken(home: string, label: string, now = new Date()): { token: string; info: McpTokenInfo } {
  const clean = label.trim();
  if (clean === '') throw new Error('cần nhãn cho token (ví dụ tên máy hoặc agent dùng nó)');
  if (clean.length > MAX_LABEL_LENGTH) throw new Error(`nhãn tối đa ${MAX_LABEL_LENGTH} ký tự`);
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const record: McpTokenRecord = {
    id: crypto.randomBytes(4).toString('hex'),
    label: clean,
    hash: sha256(token),
    createdAt: now.toISOString(),
    lastUsedAt: null,
  };
  saveTokens(home, [...loadTokens(home), record]);
  return { token, info: publicInfo(record) };
}

export function revokeToken(home: string, id: string): boolean {
  const all = loadTokens(home);
  const next = all.filter((t) => t.id !== id);
  if (next.length === all.length) return false;
  saveTokens(home, next);
  return true;
}

/** Đúng token thì trả record (và ghi lastUsedAt tối đa mỗi phút một lần), sai thì null. */
export function verifyToken(home: string, token: string, now = new Date()): McpTokenInfo | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const want = Buffer.from(sha256(token), 'hex');
  const all = loadTokens(home);
  const hit = all.find((t) => {
    const have = Buffer.from(t.hash, 'hex');
    return have.length === want.length && crypto.timingSafeEqual(have, want);
  });
  if (!hit) return null;
  const last = hit.lastUsedAt ? Date.parse(hit.lastUsedAt) : 0;
  if (now.getTime() - last > 60_000) {
    hit.lastUsedAt = now.toISOString();
    saveTokens(home, all);
  }
  return publicInfo(hit);
}

export function bearerOf(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return m?.[1] ?? null;
}
