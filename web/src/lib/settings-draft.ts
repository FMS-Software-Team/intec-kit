/**
 * Pure dirty-state comparison for the Cài đặt form, so the sticky save bar and the status line
 * cannot disagree and the rule can be tested without a DOM.
 */
export type SettingsEffort = '' | 'low' | 'medium' | 'high';

export interface SettingsDraft {
  maxParallel: string;
  model: string | null;
  /** `<name> [--arg …]` for `defaults.skill`; empty means the built-in default. */
  skill: string;
  effort: SettingsEffort;
  notifyThread: string;
  intervalSeconds: string;
  runWindow: string;
}

const FIELDS: (keyof SettingsDraft)[] = [
  'maxParallel',
  'model',
  'skill',
  'effort',
  'notifyThread',
  'intervalSeconds',
  'runWindow',
];

/** `defaults.skill` from the picked name and the typed arguments; empty when no skill is picked. */
export function composeSkillSpec(name: string | null, args: string): string {
  const skill = name?.trim() ?? '';
  if (!skill) return '';
  const extra = args.trim().split(/\s+/).filter(Boolean).join(' ');
  return extra ? `${skill} ${extra}` : skill;
}

/** The inverse of {@link composeSkillSpec}, for loading a saved value into the two fields. */
export function splitSkillSpec(spec: string | null | undefined): { name: string | null; args: string } {
  const parts = (spec ?? '').trim().split(/\s+/).filter(Boolean);
  return { name: parts[0] ?? null, args: parts.slice(1).join(' ') };
}

/** True when at least one field differs from the saved snapshot. */
export function isSettingsDirty(saved: SettingsDraft, draft: SettingsDraft): boolean {
  return FIELDS.some((field) => saved[field] !== draft[field]);
}

export type SaveBarState = 'dirty' | 'saved' | 'clean';

export function saveBarState(dirty: boolean, savedNotice: boolean): SaveBarState {
  if (dirty) return 'dirty';
  return savedNotice ? 'saved' : 'clean';
}

/** One label for the status line and the sticky bar. */
export function saveBarLabel(state: SaveBarState): string {
  if (state === 'dirty') return 'Có thay đổi chưa lưu';
  if (state === 'saved') return 'Đã lưu cài đặt';
  return 'Mọi thay đổi đã đồng bộ';
}
