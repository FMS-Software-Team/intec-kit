import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bearerOf, createToken, listTokens, revokeToken, tokensPath, verifyToken } from '../src/mcp-tokens.js';

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'intec-mcp-'));
}

describe('mcp tokens', () => {
  it('chỉ lưu hash, file 0600, token chỉ trả một lần', () => {
    const home = tmpHome();
    const { token, info } = createToken(home, 'laptop');
    const raw = fs.readFileSync(tokensPath(home), 'utf-8');
    expect(raw).not.toContain(token);
    if (process.platform !== 'win32') expect(fs.statSync(tokensPath(home)).mode & 0o777).toBe(0o600);
    expect(listTokens(home)).toEqual([info]);
    expect(JSON.stringify(listTokens(home))).not.toContain('hash');
  });
  it('verify đúng/sai, ghi lastUsedAt, revoke', () => {
    const home = tmpHome();
    const { token, info } = createToken(home, 'a');
    expect(verifyToken(home, `${token}x`)).toBeNull();
    expect(verifyToken(home, 'nope')).toBeNull();
    expect(verifyToken(home, token)?.id).toBe(info.id);
    expect(listTokens(home)[0]?.lastUsedAt).not.toBeNull();
    expect(revokeToken(home, info.id)).toBe(true);
    expect(verifyToken(home, token)).toBeNull();
    expect(revokeToken(home, info.id)).toBe(false);
  });
  it('từ chối nhãn rỗng hoặc quá dài; đọc Bearer', () => {
    const home = tmpHome();
    expect(() => createToken(home, '  ')).toThrow();
    expect(() => createToken(home, 'x'.repeat(61))).toThrow();
    expect(bearerOf('Bearer abc')).toBe('abc');
    expect(bearerOf('Basic abc')).toBeNull();
    expect(bearerOf(undefined)).toBeNull();
  });
});
