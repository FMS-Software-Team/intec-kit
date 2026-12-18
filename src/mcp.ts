/**
 * `intec mcp`: MCP server (stdio, JSON-RPC 2.0, một message mỗi dòng) để agent điều khiển hàng đợi
 * todo của intec. Mỗi tool chạy lại chính CLI `intec` với `--json`, nên hành vi luôn trùng với
 * lệnh tay và không có đường ghi dữ liệu thứ hai.
 */
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseOptionalSkillSpec } from './todos/skill-spec.js';

export const PROTOCOL_VERSION = '2025-06-18';

export interface CliResult { status: number; stdout: string; stderr: string }
/** Chạy `intec <args>`, đưa `stdin` vào nếu có. Tách ra để test không cần spawn thật. */
export type CliRunner = (args: string[], stdin?: string) => CliResult | Promise<CliResult>;

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Trả argv cho CLI (và stdin nếu cần) từ input đã kiểm. */
  build(input: Record<string, unknown>): { args: string[]; stdin?: string };
  readOnly: boolean;
}

function str(input: Record<string, unknown>, key: string, required = true): string | undefined {
  const v = input[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw new Error(`thiếu tham số "${key}"`);
    return undefined;
  }
  if (typeof v !== 'string') throw new Error(`"${key}" phải là chuỗi`);
  return v;
}

function todoId(input: Record<string, unknown>): string {
  const v = input.id;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new Error('"id" phải là số nguyên dương');
  return String(n);
}

const idSchema = { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'] };

export const TOOLS: ToolDef[] = [
  {
    name: 'project_list',
    description: 'Danh sách dự án trong ~/.config/intec/projects.yaml.',
    inputSchema: { type: 'object', properties: {} },
    readOnly: true,
    build: () => ({ args: ['project', 'list', '--json'] }),
  },
  {
    name: 'todo_list',
    description: 'Hàng đợi todo. Mặc định ẩn todo đã approved/cancelled.',
    inputSchema: { type: 'object', properties: { all: { type: 'boolean' } } },
    readOnly: true,
    build: (i) => ({ args: ['todo', 'list', '--json', ...(i.all === true ? ['--all'] : [])] }),
  },
  {
    name: 'todo_show',
    description: 'Chi tiết một todo: state, branch, worktree, verify, preview.',
    inputSchema: idSchema,
    readOnly: true,
    build: (i) => ({ args: ['todo', 'show', todoId(i), '--json'] }),
  },
  {
    name: 'todo_ask',
    description: 'Các agent đang chạy và chờ người trả lời, kèm câu hỏi.',
    inputSchema: { type: 'object', properties: {} },
    readOnly: true,
    build: () => ({ args: ['todo', 'ask', '--json'] }),
  },
  {
    name: 'todo_add',
    description: 'Xếp một brief đã chốt vào hàng đợi. Cần ít nhất một project; project đầu tiên chạy agent.',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'Nội dung handoff brief' },
        projects: { type: 'array', items: { type: 'string' }, minItems: 1 },
        name: { type: 'string' },
        skill: {
          type: 'string',
          description: 'Skill worker chạy: "<tên> [--đối-số]", ví dụ "ak-cook". Bỏ trống thì dùng runner.skill/defaults.skill (mặc định ak-vibe --beta).',
        },
        after: { type: 'array', items: { type: 'integer' } },
        verify: { type: 'boolean' },
        now: { type: 'boolean' },
      },
      required: ['brief', 'projects'],
    },
    readOnly: false,
    build: (i) => {
      const projects = i.projects;
      if (!Array.isArray(projects) || projects.length === 0 || projects.some((p) => typeof p !== 'string' || p === '')) {
        throw new Error('"projects" phải là mảng chuỗi không rỗng');
      }
      const args = ['todo', 'add', '--brief-file', '-', '--project', projects.join(',')];
      const name = str(i, 'name', false);
      if (name) args.push('--name', name);
      // Blank or null means "not set", as the description promises: the configured skill applies.
      const skill = parseOptionalSkillSpec(i.skill, '"skill"');
      if (skill) args.push('--skill', skill);
      if (Array.isArray(i.after) && i.after.length > 0) {
        if (i.after.some((n) => !Number.isInteger(n) || (n as number) < 1)) throw new Error('"after" phải là các id nguyên dương');
        args.push('--after', i.after.join(','));
      }
      // The two-session review is gone; a caller still asking for it is told so instead of ignored.
      if (i.review !== undefined) throw new Error('"review" không còn được hỗ trợ: intec đã bỏ review hai phiên');
      if (i.verify === true) args.push('--verify');
      if (i.now === true) args.push('--now');
      return { args, stdin: str(i, 'brief') };
    },
  },
  {
    name: 'todo_reply',
    description: 'Trả lời agent đang chờ (xem todo_ask).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1 }, text: { type: 'string' } },
      required: ['id', 'text'],
    },
    readOnly: false,
    build: (i) => ({ args: ['todo', 'reply', todoId(i), '--text-file', '-'], stdin: str(i, 'text') }),
  },
  {
    name: 'todo_send',
    description: 'Giao thêm việc cho worker đã done/failed và chạy lại.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1 }, text: { type: 'string' } },
      required: ['id', 'text'],
    },
    readOnly: false,
    build: (i) => ({ args: ['todo', 'send', todoId(i), '--text-file', '-'], stdin: str(i, 'text') }),
  },
  {
    name: 'todo_cancel',
    description: 'Huỷ một todo.',
    inputSchema: idSchema,
    readOnly: false,
    build: (i) => ({ args: ['todo', 'cancel', todoId(i)] }),
  },
  {
    name: 'todo_close',
    description: 'Đóng worktree của một todo đã dừng (done/approved/cancelled/failed/blocked, kể cả worktree mồ côi sau retry): xoá chúng qua Orca rồi đánh dấu đã đóng; failed/blocked giữ nguyên state và error. '
      + 'force=true xoá luôn thay đổi chưa commit trong worktree (mất phần việc đó); '
      + 'keepBranch=true giữ nhánh local dù Orca chứng minh được nhánh đã merge.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: 1 },
        force: { type: 'boolean' },
        keepBranch: { type: 'boolean' },
      },
      required: ['id'],
    },
    readOnly: false,
    build: (i) => ({
      args: [
        'todo', 'close', todoId(i), '--json',
        ...(i.force === true ? ['--force'] : []),
        ...(i.keepBranch === true ? ['--keep-branch'] : []),
      ],
    }),
  },
];

export function spawnCli(home?: string): CliRunner {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  return (args, stdin) => new Promise((resolve) => {
    const full = home ? [...args, '--home', home] : args;
    const child = spawn(process.execPath, [cli, ...full], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf-8'); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf-8'); });
    child.on('error', (e) => resolve({ status: 1, stdout, stderr: `${stderr}${e.message}` }));
    child.on('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
  });
}

export interface Rpc { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

function toolResult(text: string, isError: boolean) {
  return { content: [{ type: 'text', text }], isError };
}

export async function callTool(run: CliRunner, name: unknown, input: unknown) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return toolResult(`tool không tồn tại: ${String(name)}`, true);
  try {
    const { args, stdin } = tool.build((input ?? {}) as Record<string, unknown>);
    const r = await run(args, stdin);
    const out = r.stdout.trim() || r.stderr.trim() || '(không có output)';
    return toolResult(r.status === 0 ? out : `${out}\n(exit ${r.status})`, r.status !== 0);
  } catch (e) {
    return toolResult(e instanceof Error ? e.message : String(e), true);
  }
}

/** Xử lý một message; trả undefined cho notification (không có id). */
export async function handleMessage(run: CliRunner, msg: Rpc): Promise<Record<string, unknown> | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.id === undefined || msg.id === null) return undefined;
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: typeof asked === 'string' ? asked : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'intec', version: '1' },
      });
    }
    case 'ping': return reply({});
    case 'tools/list':
      return reply({
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.readOnly },
        })),
      });
    case 'tools/call': return reply(await callTool(run, msg.params?.name, msg.params?.arguments));
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method không hỗ trợ: ${String(msg.method)}` } };
  }
}

export function serveMcp(run: CliRunner, input = process.stdin, output = process.stdout): Promise<void> {
  const rl = readline.createInterface({ input });
  let pending = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    // Tuần tự để thứ tự trả lời khớp thứ tự gửi.
    pending = pending.then(async () => {
      let out: Record<string, unknown> | undefined;
      try {
        out = await handleMessage(run, JSON.parse(line) as Rpc);
      } catch {
        out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON không hợp lệ' } };
      }
      if (out) output.write(`${JSON.stringify(out)}\n`);
    });
  });
  return new Promise((resolve) => rl.on('close', () => { void pending.then(resolve); }));
}
