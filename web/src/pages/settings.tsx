import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Download, Loader2, Minus, Plus, RefreshCw, RotateCcw, Save, ShieldCheck,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { usePwaInstall } from '../lib/pwa';
import type { CoolifyView, ModelCache, Snapshot } from '../lib/types';
import { relative } from '../lib/format';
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

/** Every value the form can put back, captured before a save so "Hoàn tác" is possible. */
interface Draft {
  maxParallel: string;
  model: string | null;
  effort: Effort;
  notifyThread: string;
  reviewEnabled: boolean;
  reviewRounds: string;
  reviewAgent: string;
  reviewModel: string | null;
  reviewEffort: Effort;
  intervalSeconds: string;
  runWindow: string;
}

function statusLine(dirty: boolean, saved: boolean): React.ReactNode {
  if (dirty) return <span className="font-medium text-attention">Có thay đổi chưa lưu</span>;
  if (saved) {
    return (
      <span className="flex items-center gap-1.5 font-medium text-accent">
        <CheckCircle2 size={14} /> Đã lưu cài đặt
      </span>
    );
  }
  return <span className="text-ink-faint">Mọi thay đổi đã đồng bộ</span>;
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
  const [undo, setUndo] = useState<Draft | null>(null);

  const isDirty = model !== savedModel || effort !== savedEffort || maxParallel !== savedParallel
    || notifyThread !== savedNotifyThread
    || reviewEnabled !== savedReviewEnabled || reviewRounds !== savedReviewRounds
    || reviewAgent !== savedReviewAgent || reviewModel !== savedReviewModel || reviewEffort !== savedReviewEffort
    || intervalSeconds !== savedIntervalSeconds || runWindow !== savedRunWindow;

  /** What the queue holds right now, so "Hoàn tác" restores the last saved values. */
  function savedDraft(): Draft {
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

  function applyDraft(next: Draft): void {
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

  return (
    <div className="max-w-2xl space-y-6">
      <div
        className={
          savedModel
            ? 'flex items-start gap-3 rounded-lg border border-accent/35 bg-accent/10 px-4 py-3'
            : 'flex items-start gap-3 rounded-lg border border-danger/45 bg-danger/10 px-4 py-3'
        }
      >
        {savedModel ? (
          <ShieldCheck size={18} className="mt-0.5 shrink-0 text-accent" />
        ) : (
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-danger" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={savedModel ? 'text-[13px] font-semibold text-accent' : 'text-[13px] font-semibold text-danger'}>
              {savedModel ? 'Sẵn sàng chạy agent theo model đã cấu hình' : 'Agent đang bị chặn: chưa có model mặc định'}
            </span>
            <Badge tone={savedModel ? 'accent' : 'danger'}>
              {savedModel ? 'Enforced' : 'Blocked'}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-ink-dim">
            {savedModel ? (
              <>
                Mọi todo không truyền <code className="font-mono text-ink">--model</code> sẽ tự kế thừa{' '}
                <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-ink">{savedModel}</code> và luôn chạy đúng model này.
              </>
            ) : (
              <>
                Cần chọn một model mặc định bên dưới hoặc truyền <code className="font-mono text-ink">--model</code> cho từng todo; chưa cấu hình thì hệ thống từ chối spawn agent.
              </>
            )}
          </p>
        </div>
      </div>

      <section className="space-y-4">
        <SectionHead title="Cấu hình mặc định cho todo" />
        <p className="text-xs text-ink-dim">
          Giá trị được lưu trong <code className="font-mono text-ink">~/.config/intec/todos.yaml</code>. File{' '}
          <code className="font-mono text-ink">~/.pi/agent/settings.json</code> không bị ghi đè.
        </p>

        <div className="space-y-5 rounded-lg border border-line bg-panel p-4">
          <div>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="model-combobox" className="text-xs font-medium text-ink">
                Model mặc định <span className="text-danger">*</span>
              </label>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-ink-faint num">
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
              placeholder={loadingModels ? 'Đang đọc danh sách model…' : 'Chọn model mặc định (bắt buộc để chạy agent)'}
              clearLabel="Chưa cấu hình (chặn chạy agent)"
            />
            {catalogue?.error ? <p className="mt-1.5 text-xs text-attention">{catalogue.error}</p> : null}
            <p id="model-help" className="mt-1.5 text-[11px] text-ink-faint">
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
            <p className="mt-1.5 text-[11px] text-ink-faint">
              Pi map effort sang <code className="font-mono">--thinking</code> khi khởi chạy worktree.
            </p>
          </div>

          <div className="space-y-3 rounded-md border border-line bg-sunken px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-ink">Review sau khi worker xong</span>
              <Switch
                id="review-enabled"
                label="Review sau khi worker xong"
                checked={reviewEnabled}
                onChange={setReviewEnabled}
              />
            </div>
            <p className="text-[11px] text-ink-faint">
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
              <p className="mt-1.5 text-[11px] text-ink-faint">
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
                <span className="text-[11px] text-ink-faint">Trống: dùng model của todo</span>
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
            <p className="mt-1.5 text-[11px] text-ink-faint">
              Trường <code className="font-mono">maxParallel</code> trong <code className="font-mono">todos.yaml</code>; mục chờ phụ thuộc không chiếm slot.
            </p>
          </div>

          <div className="space-y-3 rounded-md border border-line bg-sunken px-3 py-3">
            <div>
              <span className="block text-xs font-medium text-ink">Lịch chạy</span>
              <p className="mt-1 text-[11px] text-ink-faint">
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
              <p className="mt-1.5 text-[11px] text-ink-faint">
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
              <p className="mt-1.5 text-[11px] text-ink-faint">
                Giờ máy, dạng <code className="font-mono">HH:MM-HH:MM</code>; qua đêm được (<code className="font-mono">22:00-06:00</code>).
                Để trống = chạy 24/7. Ngoài khung, todo chỉ chờ lâu hơn chứ không mất việc.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-sunken px-3 py-2.5">
            <div>
              <span className="block text-[11px] uppercase tracking-wider text-ink-faint">Runner được phép</span>
              <span className="text-xs text-ink-dim">
                Hỗ trợ: {snapshot.settings.allowedRunners.join(', ')}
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
            <p className="mt-1.5 text-[11px] text-ink-faint">
              Todo tạo bằng <code className="font-mono">intec todo add</code> mà không truyền{' '}
              <code className="font-mono">--notify-thread</code> sẽ báo về thread này khi xong, lỗi hoặc cần bạn trả lời.
              Để trống thì không báo.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <div className="flex items-center gap-2 text-xs">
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
              <Button variant="primary" size="md" disabled={busy} onClick={() => void save()}>
                {busy ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                {busy ? 'Đang lưu…' : 'Lưu cài đặt'}
              </Button>
            </div>
          </div>
        </div>
      </section>

      <CoolifySection />

      <InstallSection />
    </div>
  );
}

/**
 * One section for the machine-wide Coolify connection: URL, both tokens, expiry and a live
 * "Test connection". The API never returns a token, so a saved one is only a masked placeholder
 * and leaving the field blank keeps it.
 */
function CoolifySection() {
  const [view, setView] = useState<CoolifyView | null>(null);
  const [url, setUrl] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [webhookToken, setWebhookToken] = useState('');
  const [expiry, setExpiry] = useState('');
  const [busy, setBusy] = useState<'load' | 'save' | 'test' | null>('load');
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.coolify();
      setView(res);
      setUrl(res.url ?? '');
      setExpiry(res.tokenExpiresAt ? res.tokenExpiresAt.slice(0, 10) : '');
      setNote(null);
    } catch (e) {
      setNote({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(): Promise<void> {
    setBusy('save');
    setNote(null);
    try {
      const saved = await api.saveCoolify({
        url,
        ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
        ...(webhookToken.trim() ? { webhookToken: webhookToken.trim() } : {}),
        tokenExpiresAt: expiry,
      });
      setView(saved);
      setApiToken('');
      setWebhookToken('');
      setNote({ tone: 'ok', text: 'Đã lưu kết nối Coolify' });
    } catch (e) {
      setNote({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function test(): Promise<void> {
    setBusy('test');
    setNote(null);
    try {
      const result = await api.testCoolify();
      setNote({ tone: 'ok', text: `Kết nối OK · Coolify ${result.version ?? ''}`.trim() });
    } catch (e) {
      setNote({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="space-y-4">
      <SectionHead title="Coolify connection" />
      <p className="text-xs text-ink-dim">
        Kết nối dùng chung cho mọi dự án bật <code className="font-mono text-ink">coolify:</code>. Token nằm trong{' '}
        <code className="font-mono text-ink">~/.config/intec/coolify.json</code> (0600) và không bao giờ được trả về API.
      </p>

      <div className="space-y-4 rounded-lg border border-line bg-panel p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label htmlFor="coolify-url" className="block text-xs text-ink-dim">
            URL Coolify
            <Input
              id="coolify-url"
              className="mt-1"
              value={url}
              placeholder="http://192.168.1.75:8000"
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <label htmlFor="coolify-api-token" className="block text-xs text-ink-dim">
            API token
            <Input
              id="coolify-api-token"
              className="mt-1"
              type="password"
              value={apiToken}
              placeholder={view?.apiTokenMasked || 'Bearer token'}
              onChange={(event) => setApiToken(event.target.value)}
            />
          </label>
          <label htmlFor="coolify-webhook-token" className="block text-xs text-ink-dim">
            Webhook token
            <Input
              id="coolify-webhook-token"
              className="mt-1"
              type="password"
              value={webhookToken}
              placeholder={view?.webhookTokenMasked || 'tuỳ chọn, dùng cho /hooks/coolify/<token>'}
              onChange={(event) => setWebhookToken(event.target.value)}
            />
          </label>
          <label htmlFor="coolify-token-expiry" className="block text-xs text-ink-dim">
            Token hết hạn (nếu biết)
            <Input
              id="coolify-token-expiry"
              className="mt-1"
              type="date"
              value={expiry}
              onChange={(event) => setExpiry(event.target.value)}
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {view?.configured ? <Badge tone="accent">Đã cấu hình</Badge> : <Badge tone="neutral">Chưa cấu hình</Badge>}
          {view?.expiringSoon ? (
            <span className="flex items-center gap-1.5 font-medium text-attention">
              <AlertTriangle size={14} /> Token sắp hết hạn
            </span>
          ) : null}
          {view?.webhookPathTemplate ? (
            <span className="text-ink-faint">
              Webhook: <code className="font-mono text-ink">{view.webhookPathTemplate}</code>
            </span>
          ) : null}
        </div>

        {view?.error ? <p className="text-xs text-danger">{view.error}</p> : null}
        {note ? <p className={note.tone === 'ok' ? 'text-xs text-accent' : 'text-xs text-danger'}>{note.text}</p> : null}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
          <Button variant="ghost" size="md" disabled={busy !== null} onClick={() => void test()}>
            {busy === 'test' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            Test connection
          </Button>
          <Button variant="primary" size="md" disabled={busy !== null || !url.trim()} onClick={() => void save()}>
            {busy === 'save' ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
            {busy === 'save' ? 'Đang lưu…' : 'Lưu kết nối'}
          </Button>
        </div>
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
    <section className="space-y-4">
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
          <p className="text-[11px] text-ink-faint">
            Bạn đã đóng gợi ý cài ứng dụng. Mục này vẫn giữ cách cài lại bất cứ lúc nào.
          </p>
        ) : null}

        <p className="text-[11px] text-ink-faint">
          PWA chỉ hoạt động trên HTTPS hoặc localhost; mở qua địa chỉ HTTP trong mạng LAN sẽ không cài được.
        </p>
      </div>
    </section>
  );
}
