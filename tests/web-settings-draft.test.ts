import { describe, expect, it } from 'vitest';
import {
  composeSkillSpec, isSettingsDirty, saveBarLabel, saveBarState, splitSkillSpec, type SettingsDraft,
} from '../web/src/lib/settings-draft.js';

const saved: SettingsDraft = {
  maxParallel: '4',
  model: 'litellm/deepseek-v4.1',
  skill: 'ak-vibe --beta',
  effort: 'high',
  notifyThread: 'thread-1',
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
    ['skill', 'ak-cook'],
    ['effort', 'low'],
    ['notifyThread', ''],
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

describe('skill spec fields', () => {
  it('joins the picked skill and its typed arguments, and splits a saved value back', () => {
    expect(composeSkillSpec('ak-vibe', '  --beta   --base=dev ')).toBe('ak-vibe --beta --base=dev');
    expect(composeSkillSpec('ak-cook', '')).toBe('ak-cook');
    expect(composeSkillSpec(null, '--beta')).toBe('');
    expect(splitSkillSpec('ak-vibe --beta --base=dev')).toEqual({ name: 'ak-vibe', args: '--beta --base=dev' });
    expect(splitSkillSpec('')).toEqual({ name: null, args: '' });
    expect(splitSkillSpec(null)).toEqual({ name: null, args: '' });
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
