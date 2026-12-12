/**
 * Pure dirty-state comparison for the Cài đặt form, so the sticky save bar and the status line
 * cannot disagree and the rule can be tested without a DOM.
 */
export type SettingsEffort = '' | 'low' | 'medium' | 'high';

export interface SettingsDraft {
  maxParallel: string;
  model: string | null;
  effort: SettingsEffort;
  notifyThread: string;
  reviewEnabled: boolean;
  reviewRounds: string;
  reviewAgent: string;
  reviewModel: string | null;
  reviewEffort: SettingsEffort;
  intervalSeconds: string;
  runWindow: string;
}

const FIELDS: (keyof SettingsDraft)[] = [
  'maxParallel',
  'model',
  'effort',
  'notifyThread',
  'reviewEnabled',
  'reviewRounds',
  'reviewAgent',
  'reviewModel',
  'reviewEffort',
  'intervalSeconds',
  'runWindow',
];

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
