import { describe, expect, it } from 'vitest';
import { EFFORTS, effortOptions } from '../web/src/lib/efforts.js';

describe('effortOptions', () => {
  it('offers the shared EFFORTS list', () => {
    expect(effortOptions('').map((option) => option.value)).toEqual(EFFORTS.map((option) => option.value));
  });

  it('keeps an unknown effort from YAML as a dynamic option', () => {
    const options = effortOptions('xhigh');
    expect(options.at(-1)).toEqual({ value: 'xhigh', label: 'xhigh' });
    expect(options.filter((option) => option.value === 'xhigh')).toHaveLength(1);
  });

  it('does not duplicate a known effort', () => {
    expect(effortOptions('high').filter((option) => option.value === 'high')).toHaveLength(1);
  });
});
