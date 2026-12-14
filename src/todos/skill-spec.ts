import { DEFAULT_SKILL, SKILL_SPEC_MAX_CHARS } from "./types.js";

/** A worker skill as `<name> [--arg …]`: the name pi loads and the arguments it is started with. */
export interface SkillSpec {
  name: string;
  args: string[];
  /** Name and arguments joined by single spaces; what is stored and typed into the prompt. */
  text: string;
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const SKILL_ARG_RE = /^--[a-z0-9-]+(=[A-Za-z0-9._/-]+)?$/;
/** C0/C1 controls and the Unicode line/paragraph separators: anything that could start a new prompt line. */
function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/**
 * The one validator for every way a skill enters intec (`todo add --skill`, MCP `todo_add`,
 * `/api/settings`, `todos.yaml` and `projects.yaml`). The value becomes the first line of the
 * worker prompt, so it must stay one line of plain flags: a newline or a stray word here would be
 * read by the worker as an instruction.
 */
export function parseSkillSpec(value: unknown, where: string): SkillSpec {
  if (typeof value !== 'string') throw new Error(`${where} must be a string such as "${DEFAULT_SKILL}"`);
  if (hasControlCharacter(value)) throw new Error(`${where} must be one line without control characters`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${where} must name a skill, for example "${DEFAULT_SKILL}"`);
  if (trimmed.length > SKILL_SPEC_MAX_CHARS) {
    throw new Error(`${where} is longer than ${SKILL_SPEC_MAX_CHARS} characters`);
  }
  const [name, ...args] = trimmed.split(/ +/);
  if (!SKILL_NAME_RE.test(name)) {
    throw new Error(`${where}: skill name "${name}" must be lowercase-kebab (a-z, 0-9, -)`);
  }
  const bad = args.find((arg) => !SKILL_ARG_RE.test(arg));
  if (bad !== undefined) {
    throw new Error(`${where}: argument "${bad}" must look like --flag or --flag=value`);
  }
  return { name, args, text: [name, ...args].join(' ') };
}

/** A setting that may be left empty: absent, null or blank means "not set". */
export function parseOptionalSkillSpec(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  return parseSkillSpec(value, where).text;
}

/** The skill name of a stored spec; the spec was validated when it was written. */
export function skillNameOf(spec: string): string {
  return spec.trim().split(/\s+/)[0] ?? '';
}

/** The first prompt line pi reads as "load this skill" (`/skill:<name> [args]`). */
export function skillCommandLine(spec: string): string {
  return `/skill:${spec.trim()}`;
}
