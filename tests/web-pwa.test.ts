import { describe, expect, it } from 'vitest';
import { shouldShowInstallBanner } from '../web/src/lib/install-banner.js';

const chromium = { platform: 'chromium' as const, installed: false, dismissed: false };
const ios = { platform: 'ios' as const, installed: false, dismissed: false };

describe('install banner visibility', () => {
  it('offers the prompt on chromium and the share-sheet hint on ios', () => {
    expect(shouldShowInstallBanner(chromium)).toBe(true);
    expect(shouldShowInstallBanner(ios)).toBe(true);
  });

  it('stays hidden after the banner is dismissed, on both platforms', () => {
    expect(shouldShowInstallBanner({ ...chromium, dismissed: true })).toBe(false);
    expect(shouldShowInstallBanner({ ...ios, dismissed: true })).toBe(false);
  });

  it('stays hidden once installed, standalone, or with nothing to offer', () => {
    expect(shouldShowInstallBanner({ ...chromium, installed: true })).toBe(false);
    expect(shouldShowInstallBanner({ ...ios, installed: true })).toBe(false);
    expect(shouldShowInstallBanner({ platform: 'none', installed: false, dismissed: false })).toBe(false);
    // An installed app that was never dismissed is still hidden.
    expect(shouldShowInstallBanner({ platform: 'none', installed: true, dismissed: false })).toBe(false);
  });
});
