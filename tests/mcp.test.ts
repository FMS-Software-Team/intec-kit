import { describe, expect, it } from 'vitest';
import { type CliRunner, TOOLS, callTool, handleMessage } from '../src/mcp.js';

const ok = (stdout: string): CliRunner => () => ({ status: 0, stdout, stderr: '' });

describe('intec mcp', () => {
  it('initialize và tools/list', () => {
    const init = handleMessage(ok(''), { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    expect((init?.result as { protocolVersion: string } | undefined)?.protocolVersion).toBe('2025-03-26');
    const list = handleMessage(ok(''), { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect((list?.result as { tools: unknown[] } | undefined)?.tools).toHaveLength(TOOLS.length);
  });
  it('notification không trả lời; method lạ báo lỗi', () => {
    expect(handleMessage(ok(''), { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(handleMessage(ok(''), { jsonrpc: '2.0', id: 3, method: 'x' })).toHaveProperty('error');
  });
  it('todo_add chuyển brief qua stdin và ghép cờ', () => {
    let seen: { args: string[]; stdin?: string } | undefined;
    const run: CliRunner = (args, stdin) => { seen = { args, stdin }; return { status: 0, stdout: 'ok', stderr: '' }; };
    const r = callTool(run, 'todo_add', { brief: 'làm X', projects: ['a', 'b'], after: [1, 2], review: true });
    expect(r.isError).toBe(false);
    expect(seen).toEqual({
      args: ['todo', 'add', '--brief-file', '-', '--project', 'a,b', '--after', '1,2', '--review'],
      stdin: 'làm X',
    });
  });
  it('input sai hoặc CLI lỗi trả isError', () => {
    expect(callTool(ok(''), 'todo_show', { id: 0 }).isError).toBe(true);
    expect(callTool(ok(''), 'nope', {}).isError).toBe(true);
    const fail: CliRunner = () => ({ status: 1, stdout: '', stderr: 'boom' });
    const r = callTool(fail, 'todo_list', {});
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain('boom');
  });
});
