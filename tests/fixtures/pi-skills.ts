import type { SkillRun, SkillRunOptions } from '../../src/dashboard/skills.js';

/** One skill as pi's `get_commands` reply describes it. */
export interface FakeSkill {
  name: string;
  scope?: string;
  path?: string;
  description?: string;
}

/** What a machine with the kit installed answers: the default skill and its fallback. */
export const DEFAULT_FAKE_SKILLS: readonly FakeSkill[] = [{ name: 'ak-vibe' }, { name: 'ak-cook' }];

/**
 * stdout of `pi --mode rpc --no-session` after `get_commands`: an extension UI request first and a
 * non-skill command in the list, as the real pi prints, so a parser that does not filter fails.
 */
export function getCommandsStdout(skills: readonly FakeSkill[]): string {
  const commands = [
    { name: 'compact', source: 'builtin', description: 'Compact the session' },
    ...skills.map((skill) => ({
      name: `skill:${skill.name}`,
      source: 'skill',
      description: skill.description ?? `${skill.name} skill`,
      sourceInfo: {
        scope: skill.scope ?? 'user',
        path: skill.path ?? `/home/me/.pi/agent/skills/${skill.name}/SKILL.md`,
        origin: 'package',
      },
    })),
  ];
  return [
    JSON.stringify({ type: 'extension_ui_request', id: 'ui-1', method: 'setStatus', text: 'loading' }),
    JSON.stringify({ id: '1', type: 'response', command: 'get_commands', success: true, data: { commands } }),
    '',
  ].join('\n');
}

export interface FakeSkillRun {
  run: SkillRun;
  calls: { cmd: string; args: string[]; options: SkillRunOptions }[];
}

/** A pi stand-in for the skill catalogue; `skills` may change between calls. */
export function fakeSkillRun(skills: () => readonly FakeSkill[] = () => DEFAULT_FAKE_SKILLS): FakeSkillRun {
  const calls: FakeSkillRun['calls'] = [];
  return {
    calls,
    run: (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return getCommandsStdout(skills());
    },
  };
}

/** The default seam for queue tests that never look at skills: no real pi is ever started. */
export const piSkills: SkillRun = fakeSkillRun().run;
