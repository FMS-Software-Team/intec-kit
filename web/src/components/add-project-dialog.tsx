import { useMemo, useState } from 'react';
import { CheckCircle2, FolderGit2, Loader2, TriangleAlert } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { ProjectSuggestion } from '../lib/types';
import { cn } from '../lib/cn';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { Input } from './ui/input';

const KEBAB = /^[a-z0-9][a-z0-9-]*$/;

/** Empty string means the alias is usable, so the caller can render it directly. */
function aliasProblem(alias: string, taken: string[]): string {
  if (!alias) return '';
  if (!KEBAB.test(alias)) return 'alias phải là kebab-case (a-z, 0-9, dấu -)';
  return taken.includes(alias) ? 'alias đã có trong registry' : '';
}

interface AddProjectDialogProps {
  open: boolean;
  onClose: () => void;
  onAdded: (name: string) => void;
  suggestions: ProjectSuggestion[];
  taken: string[];
}

type Tab = 'orca' | 'path';

/** Two ways in: a repo Orca already knows, or a filesystem path that may need `repo add`. */
export function AddProjectDialog({ open, onClose, onAdded, suggestions, taken }: AddProjectDialogProps) {
  const [tab, setTab] = useState<Tab>('orca');
  const [picked, setPicked] = useState<string | null>(null);
  const [alias, setAlias] = useState('');
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const available = useMemo(() => suggestions.filter((s) => !s.registered), [suggestions]);
  const aliasError = aliasProblem(alias, taken);
  const pathTrimmed = path.trim();
  const pathError = pathTrimmed && !pathTrimmed.startsWith('/') && !pathTrimmed.startsWith('~/')
    ? 'cần đường dẫn tuyệt đối hoặc bắt đầu bằng ~/'
    : '';
  const selected = available.find((s) => s.repoId === picked) ?? null;

  function reset(): void {
    setPicked(null);
    setAlias('');
    setPath('');
    setError(null);
    setBusy(false);
  }

  function close(): void {
    reset();
    onClose();
  }

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);
    const body = tab === 'orca'
      ? { mode: 'orca', repoId: selected?.repoId, path: selected?.path, alias: alias || undefined }
      : { mode: 'path', path: pathTrimmed, alias: alias || undefined };
    try {
      const result = await api.addProject(body);
      onAdded(result.entry.name);
      reset();
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const canSubmit = tab === 'orca'
    ? Boolean(selected) && !aliasError
    : Boolean(pathTrimmed) && !pathError && !aliasError;

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Thêm dự án"
      description="Registry nằm ở ~/.config/intec/projects.yaml và là nguồn alias cho /advise-dispatch."
      width="min(620px, 94vw)"
      footer={
        <>
          {error ? <span className="mr-auto text-left text-xs text-danger">{error}</span> : null}
          <Button variant="ghost" size="sm" onClick={close}>
            Đóng
          </Button>
          <Button variant="primary" size="sm" disabled={!canSubmit || busy} onClick={() => void submit()}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />} Thêm
          </Button>
        </>
      }
    >
      <div className="mb-3 inline-flex rounded-md border border-line bg-canvas p-0.5 text-xs">
        {(['orca', 'path'] as Tab[]).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={tab === value}
            onClick={() => {
              setTab(value);
              setError(null);
            }}
            className={cn(
              'rounded px-3 py-1 transition-colors',
              tab === value ? 'bg-panel-2 text-ink ring-1 ring-line-strong' : 'text-ink-dim hover:text-ink',
            )}
          >
            {value === 'orca' ? 'Từ Orca' : 'Nhập path'}
          </button>
        ))}
      </div>

      {tab === 'orca' ? (
        <div className="space-y-3">
          {available.length === 0 ? (
            <p className="text-xs text-ink-faint">Mọi repo Orca đều đã có trong registry.</p>
          ) : (
            <ul className="max-h-52 overflow-y-auto rounded border border-line">
              {available.map((suggestion) => {
                const active = suggestion.repoId === picked;
                return (
                  <li key={suggestion.repoId} className={cn('border-b border-line/60 last:border-0', active ? 'bg-panel-2' : '')}>
                    <button
                      type="button"
                      onClick={() => {
                        setPicked(suggestion.repoId);
                        setAlias(suggestion.alias);
                        setError(null);
                      }}
                      className="flex w-full items-start gap-2 px-2.5 py-1.5 text-left hover:bg-panel-2/70"
                    >
                      <FolderGit2 size={13} className="mt-0.5 shrink-0 text-ink-faint" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-ink">{suggestion.displayName}</span>
                        <span className="block truncate font-mono text-[11px] text-ink-faint">{suggestion.path}</span>
                      </span>
                      {active ? <Badge className="border-accent/40 text-accent">đang chọn</Badge> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="block">
            <label htmlFor="project-alias-orca" className="mb-1 block text-[11px] uppercase tracking-wide text-ink-faint">
              Alias
            </label>
            <Input
              id="project-alias-orca"
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              placeholder="ten-du-an"
              className={aliasError ? 'border-danger/60' : ''}
            />
            {aliasError ? <span className="mt-1 block text-[11px] text-danger">{aliasError}</span> : null}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="block">
            <label htmlFor="project-path" className="mb-1 block text-[11px] uppercase tracking-wide text-ink-faint">
              Đường dẫn repo
            </label>
            <Input
              id="project-path"
              value={path}
              onChange={(event) => setPath(event.target.value)}
              placeholder="/home/ban/repos/du-an"
              className={pathError ? 'border-danger/60' : ''}
            />
            {pathError ? (
              <span className="mt-1 flex items-center gap-1 text-[11px] text-danger">
                <TriangleAlert size={11} /> {pathError}
              </span>
            ) : (
              <span className="mt-1 block text-[11px] text-ink-faint">
                Phải là git repo. Nếu Orca chưa biết repo này, intec sẽ chạy `orca repo add` trước khi ghi registry.
              </span>
            )}
          </div>
          <div className="block">
            <label htmlFor="project-alias-path" className="mb-1 block text-[11px] uppercase tracking-wide text-ink-faint">
              Alias (tuỳ chọn)
            </label>
            <Input
              id="project-alias-path"
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              placeholder="để trống thì lấy từ tên thư mục"
              className={aliasError ? 'border-danger/60' : ''}
            />
            {aliasError ? <span className="mt-1 block text-[11px] text-danger">{aliasError}</span> : null}
          </div>
        </div>
      )}
    </Dialog>
  );
}