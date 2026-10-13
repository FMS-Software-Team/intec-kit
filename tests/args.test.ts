import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';

describe('explicit harness home routing', () => {
  it('consumes a split home without treating it as a positional argument', () => {
    expect(parseArgs(['install', '--home', '/tmp/isolated-home', '--agent', 'pi,omp'])).toEqual({
      cmd: 'install', positional: [], flags: { home: '/tmp/isolated-home', agent: 'pi,omp' },
    });
  });
  it('preserves an equals-form home', () => {
    expect(parseArgs(['status', '--home=/tmp/isolated-home']).flags.home).toBe('/tmp/isolated-home');
  });
  it('rejects a missing home instead of silently routing to the real user home', () => {
    expect(() => parseArgs(['install', '--home'])).toThrow(Error);
    expect(() => parseArgs(['install', '--home', '--dry-run'])).toThrow(Error);
    expect(() => parseArgs(['install', '--home='])).toThrow(Error);
  });
});
