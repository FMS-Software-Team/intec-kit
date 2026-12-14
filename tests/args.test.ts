import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';

describe('explicit harness home routing', () => {
  it('consumes a split home without treating it as a positional argument', () => {
    expect(parseArgs(['install', '--home', '/tmp/isolated-home', '--agent', 'pi,omp'])).toEqual({
      cmd: 'install',
      positional: [],
      flags: { home: '/tmp/isolated-home', agent: 'pi,omp' },
      repeated: { home: ['/tmp/isolated-home'], agent: ['pi,omp'] },
    });
  });
  it('keeps every value of a repeatable flag', () => {
    const parsed = parseArgs(['setup', '--project', 'a=/one', '--project=b=/two']);
    expect(parsed.repeated.project).toEqual(['a=/one', 'b=/two']);
    expect(parsed.flags.project).toBe('b=/two');
  });
  it('preserves an equals-form home', () => {
    expect(parseArgs(['status', '--home=/tmp/isolated-home']).flags.home).toBe('/tmp/isolated-home');
  });
  it('parses project set --unset as one value flag', () => {
    const parsed = parseArgs(['project', 'set', 'intec-kit', '--unset', 'model,review.effort', '--dry-run']);
    expect(parsed.positional).toEqual(['set', 'intec-kit']);
    expect(parsed.flags.unset).toBe('model,review.effort');
    expect(parsed.flags['dry-run']).toBe(true);
  });
  it('rejects a missing home instead of silently routing to the real user home', () => {
    expect(() => parseArgs(['install', '--home'])).toThrow(Error);
    expect(() => parseArgs(['install', '--home', '--dry-run'])).toThrow(Error);
    expect(() => parseArgs(['install', '--home='])).toThrow(Error);
  });
});
