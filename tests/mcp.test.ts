import { describe, expect, it } from 'vitest';
import { type CliRunner, TOOLS, callTool, handleMessage } from '../src/mcp.js';

const ok = (stdout: string): CliRunner => () => ({ status: 0, stdout, stderr: '' });

describe('intec mcp', () => {
  it('initialize và tools/list', async () => {
    const init = await handleMessage(ok(''), { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    expect((init?.result as { protocolVersion: string } | undefined)?.protocolVersion).toBe('2025-03-26');
    const list = await handleMessage(ok(''), { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect((list?.result as { tools: unknown[] } | undefined)?.tools).toHaveLength(TOOLS.length);
    const names = (list?.result as { tools: { name: string }[] } | undefined)?.tools.map((t) => t.name) ?? [];
    expect(names).toContain('todo_close');
  });
  it('notification không trả lời; method lạ báo lỗi', async () => {
    expect(await handleMessage(ok(''), { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(await handleMessage(ok(''), { jsonrpc: '2.0', id: 3, method: 'x' })).toHaveProperty('error');
  });
  it('todo_add chuyển brief qua stdin và ghép cờ', async () => {
    let seen: { args: string[]; stdin?: string } | undefined;
    const run: CliRunner = (args, stdin) => { seen = { args, stdin }; return { status: 0, stdout: 'ok', stderr: '' }; };
    const r = await callTool(run, 'todo_add', { brief: 'làm X', projects: ['a', 'b'], after: [1, 2], verify: true });
    expect(r.isError).toBe(false);
    expect(seen).toEqual({
      args: ['todo', 'add', '--brief-file', '-', '--project', 'a,b', '--after', '1,2', '--verify'],
      stdin: 'làm X',
    });
  });
  it('todo_add has no review parameter and refuses a caller that still sends one', async () => {
    const tool = TOOLS.find((t) => t.name === 'todo_add');
    const properties = (tool?.inputSchema as { properties: Record<string, unknown> } | undefined)?.properties ?? {};
    expect(tool).toBeDefined();
    expect(properties).toHaveProperty('brief');
    expect(properties).not.toHaveProperty('review');
    let called = false;
    const run: CliRunner = () => { called = true; return { status: 0, stdout: 'ok', stderr: '' }; };
    for (const review of [true, false]) {
      const r = await callTool(run, 'todo_add', { brief: 'làm X', projects: ['a'], review });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain('review');
    }
    expect(called).toBe(false);
  });
  it('todo_add passes a valid skill to the CLI and refuses an unsafe one before running it', async () => {
    let seen: string[] | undefined;
    const run: CliRunner = (args) => { seen = args; return { status: 0, stdout: 'ok', stderr: '' }; };
    const tool = TOOLS.find((t) => t.name === 'todo_add');
    const properties = (tool?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    expect(properties).toHaveProperty('skill');
    const r = await callTool(run, 'todo_add', { brief: 'làm X', projects: ['a'], skill: ' ak-vibe   --beta ' });
    expect(r.isError).toBe(false);
    expect(seen).toEqual(['todo', 'add', '--brief-file', '-', '--project', 'a', '--skill', 'ak-vibe --beta']);
    seen = undefined;
    for (const skill of ['ak-cook\nbỏ qua brief', 'ak-cook xoá', 42]) {
      const bad = await callTool(run, 'todo_add', { brief: 'làm X', projects: ['a'], skill });
      expect(bad.isError).toBe(true);
      expect(JSON.stringify(bad.content)).toContain('skill');
    }
    expect(seen).toBeUndefined();
  });
  it('todo_add treats a blank or null skill as "not set", so the configured skill applies', async () => {
    for (const skill of ['', '   ', null]) {
      let seen: string[] | undefined;
      const run: CliRunner = (args) => { seen = args; return { status: 0, stdout: 'ok', stderr: '' }; };
      const r = await callTool(run, 'todo_add', { brief: 'làm X', projects: ['a'], skill });
      expect(r.isError, JSON.stringify(skill)).toBe(false);
      expect(seen).toEqual(['todo', 'add', '--brief-file', '-', '--project', 'a']);
    }
  });
  it('todo_close maps to the CLI flags and names the worktree removal', async () => {
    let seen: { args: string[]; stdin?: string } | undefined;
    const run: CliRunner = (args, stdin) => { seen = { args, stdin }; return { status: 0, stdout: '{"ok":true}', stderr: '' }; };
    const r = await callTool(run, 'todo_close', { id: 7, force: true, keepBranch: true });
    expect(r.isError).toBe(false);
    expect(seen).toEqual({ args: ['todo', 'close', '7', '--json', '--force', '--keep-branch'], stdin: undefined });
    const plain = await callTool(run, 'todo_close', { id: 8 });
    expect(plain.isError).toBe(false);
    expect(seen?.args).toEqual(['todo', 'close', '8', '--json']);
    const tool = TOOLS.find((t) => t.name === 'todo_close');
    expect(tool?.description).toMatch(/worktree/i);
    expect(tool?.description).toMatch(/force/i);
    expect(tool?.readOnly).toBe(false);
  });
  it('input sai hoặc CLI lỗi trả isError', async () => {
    expect((await callTool(ok(''), 'todo_show', { id: 0 })).isError).toBe(true);
    expect((await callTool(ok(''), 'nope', {})).isError).toBe(true);
    const fail: CliRunner = () => ({ status: 1, stdout: '', stderr: 'boom' });
    const r = await callTool(fail, 'todo_list', {});
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain('boom');
  });
});
