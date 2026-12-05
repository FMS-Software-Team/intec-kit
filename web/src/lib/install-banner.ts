/**
 * The one rule that decides whether the install banner is on screen.
 *
 * It lives apart from the React hook so it stays a plain function: the banner and its test
 * must agree on the exact same condition.
 */
export type InstallBannerPlatform = 'chromium' | 'ios' | 'none';

export interface InstallBannerState {
  platform: InstallBannerPlatform;
  /** The browser reported a finished install. */
  installed: boolean;
  /** The person closed the banner for this platform. */
  dismissed: boolean;
}

/** A dismissed or installed app keeps the banner off screen; settings holds the way back. */
export function shouldShowInstallBanner(state: InstallBannerState): boolean {
  if (state.installed || state.dismissed) return false;
  return state.platform !== 'none';
}
