import { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, RefreshCw, Save } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { ModelCache, Snapshot } from '../lib/types';
import { relative } from '../lib/format';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Combobox } from '../components/ui/combobox';
import { Input } from '../components/ui/input';
import { Segmented } from '../components/ui/segmented';
import { SectionHead } from './overview';

const EFFORTS = [
  { value: '', label: 'Mặc định' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
] as const;

type Effort = (typeof EFFORTS)[number]['value'];

export function SettingsPage({ snapshot, onSaved }: { snapshot: Snapshot; onSaved: () => void }) {
  const [maxParallel, setMaxParallel] = useState(String(snapshot.settings.maxParallel));
  const [model, setModel] = useState<string | null>(snapshot.settings.defaults.model);
  const [effort, setEffort] = useState<Effort>((snapshot.settings.defaults.effort as Effort) ?? '');
  const [catalogue, setCatalogue] = useState<ModelCache | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setMaxParallel(String(snapshot.settings.maxParallel));
    setModel(snapshot.settings.defaults.model);
    setEffort((snapshot.settings.defaults.effort as Effort) ?? '');
  }, [snapshot.settings.maxParallel, snapshot.settings.defaults.model, snapshot.settings.defaults.effort]);

  useEffect(() => {
    let alive = true;
    setLoadingModels(true);
    api.models()
      .then((cache) => {
        if (alive) setCatalogue(cache);
      })
      .catch(() => {
        if (alive) setCatalogue({ fetchedAt: new Date(0).toISOString(), error: 'không đọc được /api/models', models: [] });
      })
      .finally(() => {
        if (alive) setLoadingModels(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  async function refreshModels(): Promise<void> {
    setLoadingModels(true);
    setError(null);
    try {
      setCatalogue(await api.refreshModels());
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setLoadingModels(false);
    }
  }

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const parallel = Number(maxParallel);
      if (!Number.isInteger(parallel) || parallel < 1) throw new Error('maxParallel phải là số nguyên dương');
      await api.saveSettings({
        maxParallel: parallel,
        defaults: { model: model ?? null, effort: effort === '' ? null : effort },
      });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const options = (catalogue?.models ?? []).map((entry) => ({
    value: entry.ref,
    label: entry.ref,
    hint: [entry.context && `context ${entry.context}`, entry.thinking ? 'thinking' : null, entry.images ? 'images' : null]
      .filter(Boolean)
      .join(' · '),
  }));

  return (
    <section className="max-w-2xl space-y-5">
      <SectionHead title="Mặc định cho todo" />
      <p className="text-xs text-ink-dim">
        `intec todo add` dùng đúng các giá trị này khi brief không truyền <code className="font-mono">--model</code> /{' '}
        <code className="font-mono">--effort</code>. File <code className="font-mono">~/.pi/agent/settings.json</code> không bị đụng tới.
      </p>

      <div className="space-y-4 rounded-md border border-line bg-panel px-3 py-3">
        <div>
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="model-combobox" className="text-[11px] uppercase tracking-wide text-ink-faint">
              Model
            </label>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-ink-faint">
                {catalogue ? `cập nhật ${relative(catalogue.fetchedAt)}` : ''}
              </span>
              <Button size="sm" variant="ghost" disabled={loadingModels} onClick={() => void refreshModels()}>
                {loadingModels ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Làm mới
              </Button>
            </div>
          </div>
          <div id="model-combobox">
            <Combobox
              value={model}
              options={options}
              onChange={setModel}
              placeholder={loadingModels ? 'Đang đọc danh sách model…' : 'Chọn model mặc định'}
            />
          </div>
          {catalogue?.error ? <p className="mt-1 text-[11px] text-attention">{catalogue.error}</p> : null}
          <p className="mt-1 text-[11px] text-ink-faint">
            Danh sách đọc từ <code className="font-mono">pi --list-models</code> và được cache trong ~/.local/state/intec.
          </p>
        </div>

        <div>
          <span className="mb-1 block text-[11px] uppercase tracking-wide text-ink-faint">Effort</span>
          <Segmented value={effort} options={EFFORTS.map((option) => ({ value: option.value, label: option.label }))} onChange={setEffort} />
          <p className="mt-1 text-[11px] text-ink-faint">pi map effort sang --thinking khi Orca tạo worktree.</p>
        </div>

        <div>
          <label htmlFor="max-parallel" className="mb-1 block text-[11px] uppercase tracking-wide text-ink-faint">
            Số agent chạy song song
          </label>
          <Input
            id="max-parallel"
            type="number"
            min={1}
            value={maxParallel}
            onChange={(event) => setMaxParallel(event.target.value)}
            className="w-24"
          />
          <p className="mt-1 text-[11px] text-ink-faint">maxParallel trong todos.yaml; mục đang chờ phụ thuộc không chiếm slot.</p>
        </div>

        <div>
          <span className="mb-1 block text-[11px] uppercase tracking-wide text-ink-faint">Runner</span>
          <Badge className="border-accent/40 text-accent">{snapshot.settings.runner}</Badge>
          <span className="ml-2 text-[11px] text-ink-faint">
            chỉ pi chạy todo; danh sách hợp lệ: {snapshot.settings.allowedRunners.join(', ')}
          </span>
        </div>

        <div className="flex items-center gap-2 border-t border-line pt-3">
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void save()}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Lưu
          </Button>
          {saved ? (
            <span className="flex items-center gap-1 text-xs text-accent">
              <CheckCircle2 size={13} /> Đã lưu
            </span>
          ) : null}
          {error ? <span className="text-xs text-danger">{error}</span> : null}
        </div>
      </div>
    </section>
  );
}