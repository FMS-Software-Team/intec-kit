/**
 * Install state for the PWA: one shared source so the banner and the settings page agree.
 * Nothing here stores data; it only mirrors what the browser already decided.
 */
import { useCallback, useEffect, useState } from 'react';

export type InstallPlatform = 'chromium' | 'ios' | 'none';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const BANNER_KEY = 'intec.web.installBanner.v1';
const IOS_BANNER_KEY = 'intec.web.installBanner.ios.v1';

export interface InstallState {
  /** `chromium` has a prompt, `ios` needs the share sheet, `none` cannot install here. */
  platform: InstallPlatform;
  /** True when the app already runs as an installed window. */
  standalone: boolean;
  /** True once the browser reported a finished install. */
  installed: boolean;
  /** The person closed the banner for this platform. */
  dismissed: boolean;
}

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string): void {
  try {
    window.localStorage.setItem(key, '1');
  } catch {
    // Private mode can reject writes; the banner simply comes back next time.
  }
}

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const ios = (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios || window.matchMedia('(display-mode: standalone)').matches;
}

/** iOS installs from the share sheet, and only Safari offers it. */
export function isIosSafari(): boolean {
  const ua = window.navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && window.navigator.maxTouchPoints > 1);
  return ios && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
}

let promptEvent: BeforeInstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<(state: InstallState) => void>();

function current(): InstallState {
  const standalone = isStandalone();
  // A finished install leaves nothing to offer, even before the window reloads.
  const ios = !standalone && !installed && isIosSafari();
  const chromium = !standalone && !installed && promptEvent !== null;
  let platform: InstallPlatform = 'none';
  if (!standalone && !installed) {
    if (ios) platform = 'ios';
    else if (chromium) platform = 'chromium';
  }
  return {
    platform,
    standalone,
    installed,
    dismissed: platform !== 'none' && readFlag(platform === 'ios' ? IOS_BANNER_KEY : BANNER_KEY),
  };
}

function publish(): void {
  const next = current();
  for (const listener of listeners) listener(next);
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event: Event) => {
    // The custom button decides when the prompt opens, not the browser's own mini-infobar.
    event.preventDefault();
    promptEvent = event as BeforeInstallPromptEvent;
    publish();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    promptEvent = null;
    publish();
  });
  window.matchMedia('(display-mode: standalone)').addEventListener('change', publish);
}

export function usePwaInstall(): InstallState & {
  promptInstall: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
  dismiss: () => void;
} {
  const [state, setState] = useState<InstallState>(current);

  useEffect(() => {
    listeners.add(setState);
    setState(current());
    return () => {
      listeners.delete(setState);
    };
  }, []);

  const promptInstall = useCallback(async () => {
    const event = promptEvent;
    if (!event) return 'unavailable' as const;
    await event.prompt();
    const choice = await event.userChoice;
    promptEvent = null;
    publish();
    return choice.outcome;
  }, []);

  const dismiss = useCallback(() => {
    const platform = current().platform;
    if (platform === 'none') return;
    writeFlag(platform === 'ios' ? IOS_BANNER_KEY : BANNER_KEY);
    publish();
  }, []);

  return { ...state, promptInstall, dismiss };
}
