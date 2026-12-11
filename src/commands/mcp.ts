import { createToken, listTokens, revokeToken } from '../mcp-tokens.js';

const USAGE = `usage: intec mcp token <create|list|revoke>
  create --label <tên>   tạo token (chỉ hiện một lần)
  list                   token đang có (không hiện giá trị)
  revoke <id>            thu hồi`;

/** Token cho transport HTTP: `intec web` chấp nhận `Authorization: Bearer <token>` ở POST /mcp. */
export function mcpToken(home: string, flags: Record<string, string | boolean>, positional: string[]): void {
  const [action, arg] = positional;
  if (action === 'create') {
    const label = typeof flags.label === 'string' ? flags.label : '';
    const { token, info } = createToken(home, label);
    if (flags.json === true) {
      console.log(JSON.stringify({ token, ...info }));
      return;
    }
    console.log(`token ${info.id} (${info.label}) — lưu ngay, sẽ không hiện lại:\n\n  ${token}\n`);
    console.log('Dùng với intec web (mặc định http://127.0.0.1:4317):');
    console.log(`  claude mcp add --transport http intec http://127.0.0.1:4317/mcp --header "Authorization: Bearer ${token}"`);
    console.log('Qua tunnel: thay địa chỉ bằng host đã khai với --public-host.');
    return;
  }
  if (action === 'list') {
    const tokens = listTokens(home);
    if (flags.json === true) {
      console.log(JSON.stringify(tokens));
      return;
    }
    if (tokens.length === 0) console.log('(chưa có token nào)');
    for (const t of tokens) console.log(`${t.id}  ${t.label}  tạo ${t.createdAt}  dùng gần nhất ${t.lastUsedAt ?? 'chưa'}`);
    return;
  }
  if (action === 'revoke') {
    if (!arg) throw new Error(USAGE);
    if (!revokeToken(home, arg)) throw new Error(`không có token ${arg}`);
    console.log(`đã thu hồi token ${arg}`);
    return;
  }
  throw new Error(USAGE);
}
