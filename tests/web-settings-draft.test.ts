import { describe, expect, it } from 'vitest';
import { isSettingsDirty, saveBarLabel, saveBarState, type SettingsDraft } from '../web/src/lib/settings-draft.js';

const saved: SettingsDraft = {
  maxParallel: '4',
  model: 'litellm/deepseek-v4.1',
  effort: 'high',
  notifyThread: 'thread-1',
  reviewEnabled: true,
  reviewRounds: '4',
  reviewAgent: 'pi',
  reviewModel: null,
  reviewEffort: '',
  intervalSeconds: '90',
  runWindow: '08:00-18:00',
};

describe('isSettingsDirty', () => {
  it('is clean when the form still matches the saved snapshot', () => {
    expect(isSettingsDirty(saved, { ...saved })).toBe(false);
  });

  it.each<[keyof SettingsDraft, SettingsDraft[keyof SettingsDraft]]>([
    ['maxParallel', '5'],
    ['model', null],
    ['effort', 'low'],
    ['notifyThread', ''],
    ['reviewEnabled', false],
    ['reviewRounds', '6'],
    ['reviewAgent', ''],
    ['reviewModel', 'litellm/gpt-5'],
    ['reviewEffort', 'medium'],
    ['intervalSeconds', '120'],
    ['runWindow', ''],
  ])('notices a changed %s', (field, value) => {
    expect(isSettingsDirty(saved, { ...saved, [field]: value })).toBe(true);
  });

  it('treats a cleared model as a change even when the rest is untouched', () => {
    expect(isSettingsDirty(saved, { ...saved, model: null })).toBe(true);
    expect(isSettingsDirty({ ...saved, model: null }, { ...saved, model: null })).toBe(false);
  });
});

describe('save bar state', () => {
  it('prioritises unsaved edits over the saved flash', () => {
    expect(saveBarState(true, true)).toBe('dirty');
    expect(saveBarState(false, true)).toBe('saved');
    expect(saveBarState(false, false)).toBe('clean');
  });

  it('gives one label per state', () => {
    expect(saveBarLabel('dirty')).toBe('Có thay đổi chưa lưu');
    expect(saveBarLabel('saved')).toBe('Đã lưu cài đặt');
    expect(saveBarLabel('clean')).toBe('Mọi thay đổi đã đồng bộ');
  });
});
