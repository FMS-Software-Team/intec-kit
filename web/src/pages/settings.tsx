import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Loader2, Minus, Plus, RefreshCw, RotateCcw, Save, ShieldCheck,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { ModelCache, Snapshot } from '../lib/types';
import { relative } from '../lib/format';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Combobox } from '../components/ui/combobox';
import { Input } from '../components/ui/input';
import { Segmented } from '../components/ui/segmented';
import { useToast } from '../components/ui/toast';
import { SectionHead } from './overview';

const EFFORTS = [
  { value: '', label: 'Mặc định' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
] as const;

type Effort = (typeof EFFORTS)[number]['value'];

export function SettingsPage({ snapshot, onSaved }: { snapshot: Snapshot; onSaved: () => Promise<void> | void }) {
  const toast = useToast();
  const savedModel = snapshot.settings.defaults.model ?? null;
  const savedEffort = ((snapshot.settings.defaults.effort as Effort) ?? '');
  const savedParallel = String(snapshot.settings.maxParallel);

  const [maxParallel, setMaxParallel] = useState(savedParallel);
  const [model, setModel] = useState<string | null>(savedModel);
  const [effort, setEffort] = useState<Effort>(savedEffort);
  const [catalogue, setCatalogue] = useState<ModelCache | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const isDirty = model !== savedModel || effort !== savedEffort || maxParallel !== savedParallel;

  // Sync incoming SSE updates only when there are no unsaved edits in the form.
  useEffect(() => {
    if (isDirty) return;
    setMaxParallel(savedParallel);
    setModel(savedModel);
    setEffort(savedEffort);
  }, [isDirty, savedParallel, savedModel, savedEffort]);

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
    try {
      const parallel = Number(maxParallel);
      if (!Number.isInteger(parallel) || parallel < 1) {
        throw new Error('Số agent chạy song song phải là số nguyên dương');
      }
      await api.saveSettings({
        maxParallel: parallel,
        defaults: { model: model ?? null, effort: effort === '' ? null : effort },
      });
      await onSaved();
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
  }, [effort, maxParallel, model, onSaved, toast]);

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

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-sunken px-3 py-2.5">
            <div>
              <span className="block text-[11px] uppercase tracking-wider text-ink-faint">Runner được phép</span>
              <span className="text-xs text-ink-dim">
                Hỗ trợ: {snapshot.settings.allowedRunners.join(', ')}
              </span>
            </div>
            <Badge tone="accent">{snapshot.settings.runner}</Badge>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <div className="flex items-center gap-2 text-xs">
              {isDirty ? (
                <span className="font-medium text-attention">Có thay đổi chưa lưu</span>
              ) : savedNotice ? (
                <span className="flex items-center gap-1.5 font-medium text-accent">
                  <CheckCircle2 size={14} /> Đã lưu cài đặt
                </span>
              ) : (
                <span className="text-ink-faint">Mọi thay đổi đã đồng bộ</span>
              )}
              {error ? <span className="text-danger">{error}</span> : null}
            </div>

            <div className="flex items-center gap-2">
              {isDirty ? (
                <Button variant="ghost" size="sm" disabled={busy} onClick={resetDraft}>
                  <RotateCcw size={13} /> Khôi phục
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
    </div>
  );
}
