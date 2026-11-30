import fs from 'node:fs';
import path from 'node:path';

/**
 * Restricted YAML reader for `~/.config/intec/todos.yaml`.
 *
 * A pi extension runs inside the agent process, where the kit's `yaml` dependency is
 * not installed, so the extension reads the queue with this line-based parser instead.
 * It only supports the shapes `saveTodos` writes (nested mappings, lists of mappings,
 * inline `[a, b]` lists, quoted scalars and `|` block scalars); anything else throws
 * instead of guessing.
 */

export type YamlScalar = string | number | boolean | null;
export type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue };

interface Line {
  indent: number;
  text: string;
}

function toLines(source: string): Line[] {
  return source
    .split('\n')
    .map((raw) => raw.replace(/\r$/, ''))
    .filter((raw) => raw.trim() !== '' && !/^\s*#/.test(raw))
    .map((raw) => ({ indent: raw.length - raw.trimStart().length, text: raw.trim() }));
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
  }
  return value;
}

function scalarOf(value: string): YamlValue {
  const raw = value.trim();
  if (raw === '' || raw === 'null' || raw === '~') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (/^-?\d*\.\d+$/.test(raw)) return Number(raw);
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim();
    return inner === '' ? [] : inner.split(',').map((part) => scalarOf(part));
  }
  return unquote(raw);
}

function splitKey(text: string): { key: string; rest: string } | null {
  const at = text.indexOf(':');
  if (at <= 0) return null;
  const key = unquote(text.slice(0, at).trim());
  const rest = text.slice(at + 1).trim();
  return { key, rest };
}

class Parser {
  private i = 0;
  constructor(private readonly lines: Line[]) {}

  parse(): YamlValue {
    if (this.lines.length === 0) return {};
    return this.block(this.lines[0].indent);
  }

  private peek(): Line | undefined {
    return this.lines[this.i];
  }

  /** Parses a mapping or sequence at exactly `indent`, stopping at a shallower line. */
  private block(indent: number): YamlValue {
    const first = this.peek();
    if (!first) return {};
    return first.text.startsWith('- ') || first.text === '-' ? this.sequence(indent) : this.mapping(indent);
  }

  private mapping(indent: number): { [key: string]: YamlValue } {
    const out: { [key: string]: YamlValue } = {};
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) return out;
      if (line.indent > indent) throw new Error(`todos.yaml: unexpected indentation at "${line.text}"`);
      if (line.text.startsWith('- ')) return out;
      const entry = splitKey(line.text);
      if (!entry) throw new Error(`todos.yaml: expected "key: value", got "${line.text}"`);
      this.i++;
      out[entry.key] = this.value(entry.rest, indent);
    }
  }

  private sequence(indent: number): YamlValue[] {
    const out: YamlValue[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) return out;
      if (line.indent > indent) throw new Error(`todos.yaml: unexpected indentation at "${line.text}"`);
      if (!line.text.startsWith('- ') && line.text !== '-') return out;
      const rest = line.text === '-' ? '' : line.text.slice(2).trim();
      this.i++;
      if (rest === '') {
        const next = this.peek();
        out.push(next && next.indent > indent ? this.block(next.indent) : null);
        continue;
      }
      const entry = splitKey(rest);
      if (!entry) {
        out.push(scalarOf(rest));
        continue;
      }
      // `- id: 1` starts a mapping whose remaining keys are indented at `indent + 2`.
      const itemIndent = indent + 2;
      const item: { [key: string]: YamlValue } = {};
      item[entry.key] = this.value(entry.rest, itemIndent);
      const next = this.peek();
      if (next && next.indent === itemIndent && !next.text.startsWith('- ')) {
        Object.assign(item, this.mapping(itemIndent));
      }
      out.push(item);
    }
  }

  /** `rest` is what follows `key:`; a block scalar or a more-indented child is consumed here. */
  private value(rest: string, parentIndent: number): YamlValue {
    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      return this.blockScalar(parentIndent, rest.startsWith('>'));
    }
    if (rest === '') {
      const next = this.peek();
      if (!next || next.indent <= parentIndent) return null;
      return this.block(next.indent);
    }
    return scalarOf(rest);
  }

  private blockScalar(parentIndent: number, folded: boolean): string {
    const parts: string[] = [];
    let contentIndent: number | null = null;
    while (this.i < this.lines.length) {
      // Block content keeps its own indentation, which the line index normally drops,
      // so the scalar is rebuilt from the trimmed line with relative spaces only.
      const line = this.lines[this.i];
      if (line.indent <= parentIndent) break;
      contentIndent ??= line.indent;
      parts.push(' '.repeat(Math.max(0, line.indent - contentIndent)) + line.text);
      this.i++;
    }
    return parts.join(folded ? ' ' : '\n');
  }
}

export function parseYaml(source: string): YamlValue {
  return new Parser(toLines(source)).parse();
}

// ---------------------------------------------------------------------------
// queue snapshot

export interface TodoSnapshot {
  id: number;
  state: string;
  projects: string[];
  agent: string;
  model: string | null;
  effort: string | null;
  name: string;
  worktreePath: string | null;
  /** Extra repo worktrees that belong to the same todo. */
  worktrees: string[];
  orcaSessionId: string | null;
}

export interface QueueDefaultsSnapshot {
  agent: string;
  model: string | null;
  effort: string | null;
}

export interface QueueSnapshot {
  maxParallel: number;
  defaults: QueueDefaultsSnapshot;
  items: TodoSnapshot[];
}

function str(value: YamlValue | undefined): string | null {
  return typeof value === 'string' && value ? value : null;
}

function strings(value: YamlValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => str(v)).filter((v): v is string => v !== null);
}

function record(value: YamlValue | undefined): { [key: string]: YamlValue } {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** Missing file = null, so a session outside the queue is a silent no-op. */
export function readQueue(file: string): QueueSnapshot | null {
  if (!fs.existsSync(file)) return null;
  const root = record(parseYaml(fs.readFileSync(file, 'utf-8')));
  const rawDefaults = record(root.defaults);
  const defaults: QueueDefaultsSnapshot = {
    agent: str(rawDefaults.agent) ?? 'pi',
    model: str(rawDefaults.model),
    effort: str(rawDefaults.effort),
  };
  const items = (Array.isArray(root.items) ? root.items : []).map((raw): TodoSnapshot => {
    const item = record(raw);
    const id = item.id;
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
      throw new Error('todos.yaml: every item needs a positive integer id');
    }
    return {
      id,
      state: str(item.state) ?? 'ready',
      projects: strings(item.projects),
      agent: str(item.agent) ?? 'pi',
      model: str(item.model),
      effort: str(item.effort),
      name: str(item.name) ?? `todo-${id}`,
      worktreePath: str(item.worktreePath),
      worktrees: strings(item.worktrees),
      orcaSessionId: str(item.orcaSessionId),
    };
  });
  const maxParallel = typeof root.maxParallel === 'number' ? root.maxParallel : 2;
  return { maxParallel, defaults, items };
}

/** realpath when the path exists, resolved otherwise, so a symlinked cwd still matches. */
export function realPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(realPath(parent), path.basename(resolved));
  }
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function workspaceRoots(todo: TodoSnapshot): string[] {
  return [todo.worktreePath, ...todo.worktrees].filter((p): p is string => typeof p === 'string' && p !== '');
}

/**
 * The todo this session is working on: a running/dispatching item whose worktree
 * contains the session cwd. Several matches are ambiguous, so the deepest root wins.
 */
export function findTodoForCwd(items: TodoSnapshot[], cwd: string): TodoSnapshot | null {
  const here = realPath(cwd);
  let best: { todo: TodoSnapshot; depth: number } | null = null;
  for (const todo of items) {
    if (todo.state !== 'running' && todo.state !== 'dispatching') continue;
    for (const root of workspaceRoots(todo)) {
      const resolved = realPath(root);
      if (!isInside(resolved, here)) continue;
      if (!best || resolved.length > best.depth) best = { todo, depth: resolved.length };
    }
  }
  return best?.todo ?? null;
}