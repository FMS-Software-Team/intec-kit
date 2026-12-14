import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Download, Loader2, Minus, Plus, RefreshCw, RotateCcw, Save, ShieldCheck,
} from 'lucide-react';
import { api, ApiError, createMcpToken, fetchMcpTokens, revokeMcpToken, type McpTokenInfo } from '../lib/api';
import { usePwaInstall } from '../lib/pwa';
import type { ModelCache, Snapshot } from '../lib/types';
import { relative } from '../lib/format';
import { isSettingsDirty, saveBarLabel, saveBarState, type SettingsDraft } from '../lib/settings-draft';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Combobox } from '../components/ui/combobox';
import { Input } from '../components/ui/input';
import { Segmented } from '../components/ui/segmented';
import { Switch } from '../components/ui/switch';
import { useToast } from '../components/ui/toast';
import { SectionHead } from './overview';

const EFFORTS = [
  { value: '', label: 'Mặc định' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
] as const;

type Effort = (typeof EFFORTS)[number]['value'];

/** In-page shortcuts, so a long form never hides where a setting lives. */
const SECTIONS = [
  { id: 'settings-model', label: 'Model' },
  { id: 'settings-review', label: 'Review' },
  { id: 'settings-schedule', label: 'Lịch chạy' },
  { id: 'settings-runner', label: 'Runner' },
  { id: 'settings-mcp', label: 'MCP' },
  { id: 'settings-pwa', label: 'PWA' },
] as const;

function scrollToSection(id: string): void {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function statusLine(dirty: boolean, savedNotice: boolean): React.ReactNode {
  const state = saveBarState(dirty, savedNotice);
  if (state === 'dirty') {
    return <span className="font-medium text-attention">{saveBarLabel(state)}</span>;
  }
  if (state === 'saved') {
    return (
      <span className="flex items-center gap-1.5 font-medium text-accent">
        <CheckCircle2 size={14} /> {saveBarLabel(state)}
      </span>
    );
  }
  return <span className="text-ink-faint">{saveBarLabel(state)}</span>;
}

const REVIEW_ROUNDS_MIN = 1;
const REVIEW_ROUNDS_MAX = 10;
const REVIEW_ROUNDS_DEFAULT = 4;

/** Mirrors the bounds `src/todos.ts` enforces, so a typo is caught before the POST. */
const TIMER_INTERVAL_MIN = 30;
const TIMER_INTERVAL_MAX = 900;
const TIMER_WINDOW_RE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

export function SettingsPage({ snapshot, onSaved }: { snapshot: Snapshot; onSaved: () => Promise<void> | void }) {
  const toast = useToast();
  const savedModel = snapshot.settings.defaults.model ?? null;
  const savedEffort = ((snapshot.settings.defaults.effort as Effort) ?? '');
  const savedNotifyThread = snapshot.settings.defaults.notifyThread ?? '';
  const savedParallel = String(snapshot.settings.maxParallel);
  const savedReview = snapshot.settings.defaults.review ?? {};
  const savedReviewEnabled = savedReview.enabled === true;
  const savedReviewRounds = String(savedReview.rounds ?? REVIEW_ROUNDS_DEFAULT);
  const savedReviewAgent = savedReview.agent ?? '';
  const savedReviewModel = savedReview.model ?? null;
  const savedReviewEffort = ((savedReview.effort as Effort) ?? '');
  const savedIntervalSeconds = String(snapshot.settings.timer?.intervalSeconds ?? 90);
  const savedRunWindow = snapshot.settings.timer?.window ?? '';

  const [maxParallel, setMaxParallel] = useState(savedParallel);
  const [model, setModel] = useState<string | null>(savedModel);
  const [effort, setEffort] = useState<Effort>(savedEffort);
  const [notifyThread, setNotifyThread] = useState(savedNotifyThread);
  const [reviewEnabled, setReviewEnabled] = useState(savedReviewEnabled);
  const [reviewRounds, setReviewRounds] = useState(savedReviewRounds);
  const [reviewAgent, setReviewAgent] = useState(savedReviewAgent);
  const [reviewModel, setReviewModel] = useState<string | null>(savedReviewModel);
  const [reviewEffort, setReviewEffort] = useState<Effort>(savedReviewEffort);
  const [intervalSeconds, setIntervalSeconds] = useState(savedIntervalSeconds);
  const [runWindow, setRunWindow] = useState(savedRunWindow);
  const [catalogue, setCatalogue] = useState<ModelCache | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  // Values from just before the last save, so "Hoàn tác" can put them back.
  const [undo, setUndo] = useState<SettingsDraft | null>(null);

  /** What the queue holds right now, so "Hoàn tác" restores the last saved values. */
  function savedDraft(): SettingsDraft {
    return {
      maxParallel: savedParallel,
      model: savedModel,
      effort: savedEffort,
      notifyThread: savedNotifyThread,
      reviewEnabled: savedReviewEnabled,
      reviewRounds: savedReviewRounds,
      reviewAgent: savedReviewAgent,
      reviewModel: savedReviewModel,
      reviewEffort: savedReviewEffort,
      intervalSeconds: savedIntervalSeconds,
      runWindow: savedRunWindow,
    };
  }

  const draft: SettingsDraft = {
    maxParallel,
    model,
    effort,
    notifyThread,
    reviewEnabled,
    reviewRounds,
    reviewAgent,
    reviewModel,
    reviewEffort,
    intervalSeconds,
    runWindow,
  };

  const isDirty = isSettingsDirty(savedDraft(), draft);

  function applyDraft(next: SettingsDraft): void {
    setMaxParallel(next.maxParallel);
    setModel(next.model);
    setEffort(next.effort);
    setNotifyThread(next.notifyThread);
    setReviewEnabled(next.reviewEnabled);
    setReviewRounds(next.reviewRounds);
    setReviewAgent(next.reviewAgent);
    setReviewModel(next.reviewModel);
    setReviewEffort(next.reviewEffort);
    setIntervalSeconds(next.intervalSeconds);
    setRunWindow(next.runWindow);
  }

  // Sync incoming SSE updates only when there are no unsaved edits in the form.
  useEffect(() => {
    if (isDirty) return;
    setMaxParallel(savedParallel);
    setModel(savedModel);
    setEffort(savedEffort);
    setNotifyThread(savedNotifyThread);
    setReviewEnabled(savedReviewEnabled);
    setReviewRounds(savedReviewRounds);
    setReviewAgent(savedReviewAgent);
    setReviewModel(savedReviewModel);
    setReviewEffort(savedReviewEffort);
    setIntervalSeconds(savedIntervalSeconds);
    setRunWindow(savedRunWindow);
  }, [
    isDirty, savedParallel, savedModel, savedEffort, savedNotifyThread, savedReviewEnabled, savedReviewRounds,
    savedReviewAgent, savedReviewModel, savedReviewEffort, savedIntervalSeconds, savedRunWindow,
  ]);

  useEffect(() => {
    let alive = true;
    setLoadingModels(true);
    api.models()
      .then((cache) => {
        if (alive) setCatalogue(cache);
      })
      .catch(() => {
        if (alive) setCatalogue({ fetchedAt: new Date(0).toISOString(), error: 'Không đọc được /api/models', models: [] });
      })
      .finally(() => {
        if (alive) setLoadingModels(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const refreshModels = useCallback(async () => {
    setLoadingModels(true);
    setError(null);
    try {
      const next = await api.refreshModels();
      setCatalogue(next);
      toast.push(`Đã làm mới ${next.models.length} model từ pi`, 'info');
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setError(msg);
      toast.push(msg, 'error');
    } finally {
      setLoadingModels(false);
    }
  }, [toast]);

  const save = useCallback(async () => {
    setBusy(true);
    setError(null);
    setSavedNotice(false);
    const previous = savedDraft();
    try {
      const parallel = Number(maxParallel);
      if (!Number.isInteger(parallel) || parallel < 1) {
        throw new Error('Số agent chạy song song phải là số nguyên dương');
      }
      const rounds = Number(reviewRounds);
      if (!Number.isInteger(rounds) || rounds < REVIEW_ROUNDS_MIN || rounds > REVIEW_ROUNDS_MAX) {
        throw new Error(`Số vòng review phải là số nguyên ${REVIEW_ROUNDS_MIN}..${REVIEW_ROUNDS_MAX}`);
      }
      const interval = Number(intervalSeconds);
      if (!Number.isInteger(interval) || interval < TIMER_INTERVAL_MIN || interval > TIMER_INTERVAL_MAX) {
        throw new Error(`Nhịp dispatch phải là số nguyên ${TIMER_INTERVAL_MIN}..${TIMER_INTERVAL_MAX} giây`);
      }
      const window = runWindow.trim();
      if (window && !TIMER_WINDOW_RE.test(window)) {
        throw new Error('Khung giờ phải có dạng HH:MM-HH:MM (vd 08:00-18:00) hoặc để trống cho 24/7');
      }
      // Only a changed schedule is written: an untouched form must not create a `timer` block.
      const timerChanged = intervalSeconds !== savedIntervalSeconds || runWindow !== savedRunWindow;
      await api.saveSettings({
        maxParallel: parallel,
        ...(timerChanged ? { timer: { intervalSeconds: interval, window: window || null } } : {}),
        defaults: {
          model: model ?? null,
          effort: effort === '' ? null : effort,
          notifyThread: notifyThread.trim() || null,
          review: {
            enabled: reviewEnabled,
            rounds,
            agent: reviewAgent.trim() || undefined,
            model: reviewModel ?? null,
            effort: reviewEffort === '' ? null : reviewEffort,
          },
        },
      });
      await onSaved();
      setUndo(previous);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
      toast.push(
        model ? `Đã lưu model mặc định: ${model}` : 'Đã lưu cài đặt (chưa đặt model mặc định)',
        'success',
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      toast.push(msg, 'error');
    } finally {
      setBusy(false);
    }
  }, [effort, intervalSeconds, maxParallel, model, notifyThread, onSaved, reviewAgent, reviewEffort,
    reviewEnabled, reviewModel, reviewRounds, runWindow, savedIntervalSeconds, savedRunWindow, toast]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && isDirty && !busy) {
        event.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDirty, busy, save]);

  function resetDraft(): void {
    setMaxParallel(savedParallel);
    setModel(savedModel);
    setEffort(savedEffort);
    setNotifyThread(savedNotifyThread);
    setReviewEnabled(savedReviewEnabled);
    setReviewRounds(savedReviewRounds);
    setReviewAgent(savedReviewAgent);
    setReviewModel(savedReviewModel);
    setReviewEffort(savedReviewEffort);
    setIntervalSeconds(savedIntervalSeconds);
    setRunWindow(savedRunWindow);
    setError(null);
  }

  function stepParallel(delta: number): void {
    const current = Number(maxParallel);
    const base = Number.isInteger(current) && current >= 1 ? current : snapshot.settings.maxParallel;
    const next = Math.min(16, Math.max(1, base + delta));
    setMaxParallel(String(next));
  }

  const options = (catalogue?.models ?? []).map((entry) => ({
    value: entry.ref,
    label: entry.ref,
    provider: entry.provider,
    hint: [entry.context && `context ${entry.context}`, entry.thinking ? 'thinking' : null, entry.images ? 'images' : null]
      .filter(Boolean)
      .join(' · '),
  }));

  const pinnedProjects = snapshot.projects.filter((p) => Boolean(p.runner?.model || p.review?.model));
  const singleAllowedRunner = snapshot.settings.allowedRunners.length <= 1;

  return (
    <div className="max-w-2xl space-y-6">
      <div
        className={
          savedModel
            ? 'flex items-start gap-3 rounded-lg border border-accent/35 bg-accent/10 px-4 py-3'
            : 'flex items-start gap-3 rounded-lg border border-line bg-sunken px-4 py-3'
        }
      >
        {savedModel ? (
          <ShieldCheck size={18} className="mt-0.5 shrink-0 text-accent" />
        ) : (
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-ink-faint" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={savedModel ? 'text-[13px] font-semibold text-accent' : 'text-[13px] font-semibold text-ink'}>
              {savedModel ? 'Agent khởi động bằng model đã cấu hình' : 'Chưa đặt model mặc định: agent dùng model mặc định của chính nó'}
            </span>
            <Badge tone={savedModel ? 'accent' : 'neutral'}>
              {savedModel ? 'Mặc định' : 'Agent tự chọn'}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-ink-dim">
            {savedModel ? (
              <>
                Mọi todo không truyền <code className="font-mono text-ink">--model</code> sẽ khởi động bằng{' '}
                <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-ink">{savedModel}</code>; bạn vẫn đổi được model ngay trong agent.
              </>
            ) : (
              <>
                Có thể chọn một model mặc định bên dưới (hoặc khai <code className="font-mono text-ink">runner.model</code> cho dự án); không đặt thì agent dùng model mặc định của chính nó, và bạn vẫn đổi được model ngay trong agent.
              </>
            )}
          </p>
        </div>
      </div>

      <nav aria-label="Mục cài đặt" className="sticky top-0 z-20 -mx-1 flex flex-wrap gap-1 border-b border-line bg-canvas/95 px-1 py-2 backdrop-blur">
        {SECTIONS.map((section) => (
          <button
            key={section.id}
            type="button"
            onClick={() => scrollToSection(section.id)}
            className="cursor-pointer rounded-md border border-line bg-panel px-2.5 py-1 text-xs font-medium text-ink-dim transition-colors hover:border-line-strong hover:text-ink"
          >
            {section.label}
          </button>
        ))}
      </nav>

      <section className="space-y-4">
        <SectionHead title="Cấu hình mặc định cho todo" />
        <p className="text-xs text-ink-dim">
          Giá trị được lưu trong <code className="font-mono text-ink">~/.config/intec/todos.yaml</code>. File{' '}
          <code className="font-mono text-ink">~/.pi/agent/settings.json</code> không bị ghi đè.
        </p>
        {pinnedProjects.length > 0 ? (
          <div className="rounded-lg border border-attention/40 bg-attention/10 px-3.5 py-2.5 text-xs text-ink">
            <p className="font-medium text-attention">
              {pinnedProjects.length} project đang ghim model riêng trong{' '}
              <code className="font-mono">~/.config/intec/projects.yaml</code> (ưu tiên cao hơn mặc định ở đây):
            </p>
            <ul className="mt-1.5 space-y-0.5 font-mono text-xs text-ink-dim">
              {pinnedProjects.map((p) => (
                <li key={p.name}>
                  <span className="font-medium text-ink">{p.name}</span>
                  {p.runner?.model ? ` · runner: ${p.runner.model}` : ''}
                  {p.review?.model ? ` · review: ${p.review.model}` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="space-y-5 rounded-lg border border-line bg-panel p-4">
          <div id="settings-model" className="scroll-mt-20">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="model-combobox" className="text-xs font-medium text-ink">
                Model mặc định <span className="text-danger">*</span>
              </label>
              <div className="flex items-center gap-2">
                <span className="text-xs text-ink-faint num">
                  {catalogue ? `${catalogue.models.length} model · cập nhật ${relative(catalogue.fetchedAt)}` : 'Đang tải danh sách'}
                </span>
                <Button size="sm" variant="ghost" disabled={loadingModels} onClick={() => void refreshModels()}>
                  {loadingModels ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Làm mới
                </Button>
              </div>
            </div>
            <Combobox
              id="model-combobox"
              value={model}
              options={options}
              onChange={setModel}
              loading={loadingModels}
              ariaDescribedBy="model-help"
              placeholder={loadingModels ? 'Đang đọc danh sách model…' : 'Chọn model mặc định (tuỳ chọn)'}
              clearLabel="Không đặt (dùng mặc định của agent)"
            />
            {catalogue?.error ? <p className="mt-1.5 text-xs text-attention">{catalogue.error}</p> : null}
            <p id="model-help" className="mt-1.5 text-xs text-ink-faint">
              Danh sách đọc từ <code className="font-mono">pi --list-models</code> và cache cục bộ. Hỗ trợ tìm nhiều từ khoá (vd: <code className="font-mono">litellm gpt</code>).
            </p>
          </div>

          <div>
            <span className="mb-1.5 block text-xs font-medium text-ink">Mức suy luận (Effort)</span>
            <Segmented
              ariaLabel="Mức suy luận"
              value={effort}
              options={EFFORTS.map((option) => ({ value: option.value, label: option.label }))}
              onChange={setEffort}
            />
            <p className="mt-1.5 text-xs text-ink-faint">
              Pi map effort sang <code className="font-mono">--thinking</code> khi khởi chạy worktree.
            </p>
          </div>

          <div id="settings-review" className="scroll-mt-20 space-y-3 rounded-md border border-line bg-sunken px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-ink">Review sau khi worker xong</span>
              <Switch
                id="review-enabled"
                label="Review sau khi worker xong"
                checked={reviewEnabled}
                onChange={setReviewEnabled}
              />
            </div>
            <p className="text-xs text-ink-faint">
              {reviewEnabled
                ? 'Đang bật: mỗi todo xong được reviewer thứ hai trong cùng worktree đọc lại diff và trao đổi mail với worker tới khi cả hai chốt.'
                : 'Đang tắt: todo xong sẽ vào thẳng danh sách chờ duyệt, không có vòng review thứ hai.'}{' '}
              Xem kết quả ở drawer của todo hoặc <code className="font-mono">intec todo show &lt;id&gt;</code>.
            </p>

            <div>
              <label htmlFor="review-rounds" className="mb-1.5 block text-xs font-medium text-ink">
                Số vòng tối đa
              </label>
              <Input
                id="review-rounds"
                type="number"
                min={REVIEW_ROUNDS_MIN}
                max={REVIEW_ROUNDS_MAX}
                value={reviewRounds}
                onChange={(event) => setReviewRounds(event.target.value)}
                className="w-20 text-center font-mono num"
              />
              <p className="mt-1.5 text-xs text-ink-faint">
                {REVIEW_ROUNDS_MIN}–{REVIEW_ROUNDS_MAX}; chạm trần thì review dừng ở <code className="font-mono">blocked</code> để người xem.
              </p>
            </div>

            <div>
              <label htmlFor="review-agent" className="mb-1.5 block text-xs font-medium text-ink">
                Agent review
              </label>
              <Input
                id="review-agent"
                value={reviewAgent}
                onChange={(event) => setReviewAgent(event.target.value)}
                placeholder="pi (mặc định theo agent của todo)"
                className="font-mono"
              />
            </div>

            <div>
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="review-model-combobox" className="text-xs font-medium text-ink">
                  Model review
                </label>
                <span className="text-xs text-ink-faint">Trống: dùng model của todo</span>
              </div>
              <Combobox
                id="review-model-combobox"
                value={reviewModel}
                options={options}
                onChange={setReviewModel}
                loading={loadingModels}
                placeholder="Chọn model cho reviewer"
                clearLabel="Dùng model của todo"
              />
            </div>

            <div>
              <span className="mb-1.5 block text-xs font-medium text-ink">Effort review</span>
              <Segmented
                ariaLabel="Mức suy luận của reviewer"
                value={reviewEffort}
                options={EFFORTS.map((option) => ({ value: option.value, label: option.label }))}
                onChange={setReviewEffort}
              />
            </div>
          </div>

          <div>
            <label htmlFor="max-parallel" className="mb-1.5 block text-xs font-medium text-ink">
              Số agent chạy song song
            </label>
            <div className="flex items-center gap-1.5">
              <Button
                size="icon"
                variant="default"
                aria-label="Giảm số agent song song"
                onClick={() => stepParallel(-1)}
              >
                <Minus size={14} />
              </Button>
              <Input
                id="max-parallel"
                type="number"
                min={1}
                max={16}
                value={maxParallel}
                onChange={(event) => setMaxParallel(event.target.value)}
                className="w-20 text-center font-mono num"
              />
              <Button
                size="icon"
                variant="default"
                aria-label="Tăng số agent song song"
                onClick={() => stepParallel(1)}
              >
                <Plus size={14} />
              </Button>
            </div>
            <p className="mt-1.5 text-xs text-ink-faint">
              Trường <code className="font-mono">maxParallel</code> trong <code className="font-mono">todos.yaml</code>; mục chờ phụ thuộc không chiếm slot.
            </p>
          </div>

          <div id="settings-schedule" className="scroll-mt-20 space-y-3 rounded-md border border-line bg-sunken px-3 py-3">
            <div>
              <span className="block text-xs font-medium text-ink">Lịch chạy</span>
              <p className="mt-1 text-xs text-ink-faint">
                Nhịp và khung giờ <code className="font-mono">intec web</code> giao việc cho agent. Giá trị đọc lại mỗi lượt, nên đổi xong không cần restart service.
              </p>
            </div>

            <div>
              <label htmlFor="timer-interval" className="mb-1.5 block text-xs font-medium text-ink">
                Nhịp dispatch (giây)
              </label>
              <Input
                id="timer-interval"
                type="number"
                min={TIMER_INTERVAL_MIN}
                max={TIMER_INTERVAL_MAX}
                value={intervalSeconds}
                onChange={(event) => setIntervalSeconds(event.target.value)}
                className="w-24 text-center font-mono num"
              />
              <p className="mt-1.5 text-xs text-ink-faint">
                {TIMER_INTERVAL_MIN}–{TIMER_INTERVAL_MAX} giây; mặc định 90.
              </p>
            </div>

            <div>
              <label htmlFor="timer-window" className="mb-1.5 block text-xs font-medium text-ink">
                Khung giờ
              </label>
              <Input
                id="timer-window"
                value={runWindow}
                onChange={(event) => setRunWindow(event.target.value)}
                placeholder="08:00-18:00"
                className="w-40 font-mono"
              />
              <p className="mt-1.5 text-xs text-ink-faint">
                Giờ máy, dạng <code className="font-mono">HH:MM-HH:MM</code>; qua đêm được (<code className="font-mono">22:00-06:00</code>).
                Để trống = chạy 24/7. Ngoài khung, todo chỉ chờ lâu hơn chứ không mất việc.
              </p>
            </div>
          </div>

          <div
            id="settings-runner"
            className="flex scroll-mt-20 flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-sunken px-3 py-2.5"
          >
            <div>
              <span className="block text-xs uppercase tracking-wider text-ink-faint">Runner</span>
              <span className="text-xs text-ink-dim">
                {singleAllowedRunner
                  ? 'Agent chạy todo trong hàng đợi'
                  : `Được phép: ${snapshot.settings.allowedRunners.join(', ')}`}
              </span>
            </div>
            <Badge tone="accent">{snapshot.settings.runner}</Badge>
          </div>

          <div>
            <label htmlFor="notify-thread" className="mb-1.5 block text-xs font-medium text-ink">
              Thread openmausbot mặc định
            </label>
            <Input
              id="notify-thread"
              value={notifyThread}
              onChange={(event) => setNotifyThread(event.target.value)}
              placeholder="Để trống nếu không báo về chat"
              className="font-mono"
            />
            <p className="mt-1.5 text-xs text-ink-faint">
              Todo tạo bằng <code className="font-mono">intec todo add</code> mà không truyền{' '}
              <code className="font-mono">--notify-thread</code> sẽ báo về thread này khi xong, lỗi hoặc cần bạn trả lời.
              Để trống thì không báo.
            </p>
          </div>
        </div>

        {/* Reachable from any section: the form is long, saving must not require scrolling to the end. */}
        <div className="sticky bottom-0 z-20 -mx-1 rounded-lg border border-line bg-panel/95 px-3.5 py-2.5 shadow-[var(--shadow-overlay)] backdrop-blur">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {statusLine(isDirty, savedNotice)}
              {error ? <span className="text-danger">{error}</span> : null}
            </div>

            <div className="flex items-center gap-2">
              {isDirty ? (
                <Button variant="ghost" size="sm" disabled={busy} onClick={resetDraft}>
                  <RotateCcw size={13} /> Khôi phục
                </Button>
              ) : null}
              {!isDirty && undo ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  title="Đặt lại các giá trị trước lần lưu vừa rồi"
                  onClick={() => {
                    applyDraft(undo);
                    setUndo(null);
                  }}
                >
                  <RotateCcw size={13} /> Hoàn tác
                </Button>
              ) : null}
              {isDirty ? (
                <Button variant="primary" size="md" disabled={busy} onClick={() => void save()}>
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                  {busy ? 'Đang lưu…' : 'Lưu cài đặt'}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      <McpSection />

      <InstallSection />
    </div>
  );
}

/** Token cho MCP qua HTTP: tạo ở đây, giá trị chỉ hiện một lần. */
function McpSection() {
  const toast = useToast();
  const [tokens, setTokens] = useState<McpTokenInfo[]>([]);
  const [label, setLabel] = useState('');
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const endpoint = `${window.location.origin}/mcp`;

  const reload = useCallback(() => {
    fetchMcpTokens().then((r) => setTokens(r.tokens)).catch((e: unknown) => {
      toast.push(e instanceof Error ? e.message : String(e), 'error');
    });
  }, [toast]);
  useEffect(reload, [reload]);

  async function create() {
    setBusy(true);
    try {
      const r = await createMcpToken(label);
      setFresh(r.token);
      setLabel('');
      reload();
    } catch (e) {
      toast.push(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    try {
      await revokeMcpToken(id);
      reload();
    } catch (e) {
      toast.push(e instanceof Error ? e.message : String(e), 'error');
    }
  }

  const command = `claude mcp add --transport http intec ${endpoint} --header "Authorization: Bearer ${fresh ?? '<token>'}"`;
  return (
    <section id="settings-mcp" className="scroll-mt-20 space-y-4">
      <SectionHead title="MCP" />
      <div className="space-y-3 rounded-lg border border-line bg-panel p-4">
        <p className="text-xs text-ink-dim">
          Cho agent điều khiển hàng đợi todo qua MCP. Endpoint:{' '}
          <code className="font-mono text-ink">{endpoint}</code> (gửi kèm{' '}
          <code className="font-mono text-ink">Authorization: Bearer &lt;token&gt;</code>). Agent chạy cùng máy có thể
          dùng <code className="font-mono text-ink">intec mcp</code> (stdio) mà không cần token.
        </p>
        <div className="flex gap-2">
          <Input
            value={label}
            placeholder="Nhãn token, ví dụ: laptop-claude"
            maxLength={60}
            onChange={(e) => setLabel(e.target.value)}
          />
          <Button variant="primary" size="md" disabled={busy || label.trim() === ''} onClick={() => void create()}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />} Tạo token
          </Button>
        </div>
        {fresh ? (
          <div className="space-y-2 rounded-md border border-line p-3">
            <p className="text-xs font-medium text-attention">Lưu token ngay, sẽ không hiện lại:</p>
            <code className="block break-all font-mono text-xs text-ink">{fresh}</code>
            <code className="block break-all font-mono text-xs text-ink-dim">{command}</code>
            <Button size="md" onClick={() => setFresh(null)}>Đã lưu</Button>
          </div>
        ) : null}
        {tokens.length === 0 ? (
          <p className="text-xs text-ink-faint">Chưa có token nào.</p>
        ) : (
          <ul className="divide-y divide-line text-xs">
            {tokens.map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-2 py-2">
                <span>
                  <span className="font-medium text-ink">{t.label}</span>{' '}
                  <span className="font-mono text-ink-faint">{t.id}</span>
                  <span className="block text-ink-faint">
                    Tạo {relative(t.createdAt)} · dùng gần nhất {t.lastUsedAt ? relative(t.lastUsedAt) : 'chưa'}
                  </span>
                </span>
                <Button variant="danger" size="sm" onClick={() => void revoke(t.id)}>Thu hồi</Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

/**
 * The banner is dismissible, so the settings page keeps a permanent way to install or, on
 * iOS where no prompt exists, the instructions for the share sheet.
 */
function InstallSection() {
  const { platform, standalone, installed, dismissed, promptInstall } = usePwaInstall();
  // `installed` covers the moment between `appinstalled` and the next page load.
  const isInstalled = standalone || installed;
  return (
    <section id="settings-pwa" className="scroll-mt-20 space-y-4">
      <SectionHead title="Cài ứng dụng" />
      <div className="space-y-3 rounded-lg border border-line bg-panel p-4">
        <p className="text-xs text-ink-dim">
          {isInstalled
            ? 'intec web đang chạy như ứng dụng đã cài. Mở từ màn hình chính để dùng toàn màn hình.'
            : 'Cài intec web lên màn hình chính để mở toàn màn hình và giữ kết nối realtime khi quay lại app.'}
        </p>

        {isInstalled ? <Badge tone="accent">Đã cài</Badge> : null}

        {!isInstalled && platform === 'chromium' ? (
          <Button variant="primary" size="md" onClick={() => void promptInstall()}>
            <Download size={14} /> Cài ứng dụng
          </Button>
        ) : null}

        {!isInstalled && platform === 'ios' ? (
          <p className="text-xs text-ink-dim">
            Trên iPhone: mở Safari, chạm <span className="font-medium text-ink">Chia sẻ</span> rồi chọn{' '}
            <span className="font-medium text-ink">Thêm vào Màn hình chính</span>.
          </p>
        ) : null}

        {!isInstalled && platform === 'none' ? (
          <p className="text-xs text-ink-dim">
            Trình duyệt này chưa mời cài. Dùng Chrome, Edge hoặc Safari trên HTTPS, hoặc mở từ localhost.
          </p>
        ) : null}

        {!isInstalled && dismissed ? (
          <p className="text-xs text-ink-faint">
            Bạn đã đóng gợi ý cài ứng dụng. Mục này vẫn giữ cách cài lại bất cứ lúc nào.
          </p>
        ) : null}

        <p className="text-xs text-ink-faint">
          PWA chỉ hoạt động trên HTTPS hoặc localhost; mở qua địa chỉ HTTP trong mạng LAN sẽ không cài được.
        </p>
      </div>
    </section>
  );
}
