import { Download, Share, X } from 'lucide-react';
import { Button } from './ui/button';
import { usePwaInstall } from '../lib/pwa';
import { shouldShowInstallBanner } from '../lib/install-banner';

/**
 * One row, 44px tall, under the header. It disappears for good once installed or dismissed,
 * and the settings page keeps a way back in either case.
 */
export function PwaInstallBanner() {
  const state = usePwaInstall();
  if (!shouldShowInstallBanner(state)) return null;
  const { promptInstall, dismiss } = state;
  const ios = state.platform === 'ios';
  return (
    <section
      aria-label="Cài ứng dụng"
      className="flex min-h-11 shrink-0 items-center gap-2 border-b border-line bg-panel/70 px-3 text-xs text-ink-dim"
    >
      {ios ? (
        <Share size={14} className="shrink-0 text-accent" />
      ) : (
        <Download size={14} className="shrink-0 text-accent" />
      )}
      <span className="min-w-0 flex-1 truncate">
        {ios ? 'Chia sẻ · Thêm vào Màn hình chính để cài intec web' : 'Cài intec web để mở toàn màn hình'}
      </span>
      {ios ? null : (
        <Button size="md" variant="primary" className="h-11 px-2.5" onClick={() => void promptInstall()}>
          Cài ứng dụng
        </Button>
      )}
      <Button
        size="icon"
        variant="ghost"
        className="size-11"
        aria-label="Đóng gợi ý cài ứng dụng"
        onClick={dismiss}
      >
        <X size={15} />
      </Button>
    </section>
  );
}
