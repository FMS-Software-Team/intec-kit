import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, FolderGit2, Loader2, TriangleAlert } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { ProjectSuggestion } from '../lib/types';
import { cn } from '../lib/cn';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { Input } from './ui/input';
import { useToast } from './ui/toast';

const KEBAB = /^[a-z0-9][a-z0-9-]*$/;

/** Empty string means the alias is usable, so the caller can render it directly. */
function aliasProblem(alias: string, taken: string[]): string {
  if (!alias) return '';
  if (!KEBAB.test(alias)) return 'alias phải là kebab-case (a-z, 0-9, dấu -)';
  return taken.includes(alias) ? 'alias đã có trong registry' : '';
}

interface AddProjectDialogProps {
  open: boolean;
  initialRepoId?: string | null;
  onClose: () => void;
  onAdded: (name: string) => void;
  suggestions: ProjectSuggestion[];
  taken: string[];
}

type Tab = 'orca' | 'path';

/** Two ways in: a repo Orca already knows, or a filesystem path that may need `repo add`. */
export function AddProjectDialog({
  open,
  initialRepoId = null,
  onClose,
  onAdded,
  suggestions,
  taken,
}: AddProjectDialogProps) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('orca');
  const [picked, setPicked] = useState<string | null>(null);
  const [alias, setAlias] = useState('');
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const available = useMemo(() => suggestions.filter((s) => !s.registered), [suggestions]);

  useEffect(() => {
    if (!open) return;
    if (initialRepoId) {
      const match = available.find((s) => s.repoId === initialRepoId);
      if (match) {
        setTab('orca');
        setPicked(match.repoId);
        setAlias(match.alias);
        setError(null);
      }
    }
  }, [open, initialRepoId, available]);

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
      toast.push(`Đã thêm dự án "${result.entry.name}"`, 'success');
      onAdded(result.entry.name);
      reset();
      onClose();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setError(msg);
      toast.push(msg, 'error');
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
            {busy ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />} Thêm dự án
          </Button>
        </>
      }
    >
      <div className="mb-3 inline-flex rounded-md border border-line bg-sunken p-1 text-xs">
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
              'cursor-pointer rounded-[5px] px-3 py-1 font-medium transition-colors',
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
            <p className="rounded-md border border-dashed border-line px-3 py-4 text-center text-xs text-ink-faint">
              Mọi repo Orca đều đã có trong registry.
            </p>
          ) : (
            <ul className="max-h-52 overflow-y-auto rounded-md border border-line bg-sunken">
              {available.map((suggestion) => {
                const active = suggestion.repoId === picked;
                return (
                  <li key={suggestion.repoId} className={cn('border-b border-line last:border-0', active ? 'bg-panel-2' : '')}>
                    <button
                      type="button"
                      onClick={() => {
                        setPicked(suggestion.repoId);
                        setAlias(suggestion.alias);
                        setError(null);
                      }}
                      className="flex w-full cursor-pointer items-start gap-2.5 px-3 py-2 text-left hover:bg-panel-2/70"
                    >
                      <FolderGit2 size={14} className="mt-0.5 shrink-0 text-ink-faint" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-ink">{suggestion.displayName}</span>
                        <span className="block truncate font-mono text-[11px] text-ink-faint">{suggestion.path}</span>
                      </span>
                      {active ? <Badge tone="accent">đang chọn</Badge> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="block">
            <label htmlFor="project-alias-orca" className="mb-1.5 block text-xs font-medium text-ink">
              Alias
            </label>
            <Input
              id="project-alias-orca"
              value={alias}
              invalid={Boolean(aliasError)}
              onChange={(event) => setAlias(event.target.value)}
              placeholder="ten-du-an"
            />
            {aliasError ? <span className="mt-1 block text-xs text-danger">{aliasError}</span> : null}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="block">
            <label htmlFor="project-path" className="mb-1.5 block text-xs font-medium text-ink">
              Đường dẫn repo
            </label>
            <Input
              id="project-path"
              value={path}
              invalid={Boolean(pathError)}
              onChange={(event) => setPath(event.target.value)}
              placeholder="/home/ban/repos/du-an"
            />
            {pathError ? (
              <span className="mt-1 flex items-center gap-1 text-xs text-danger">
                <TriangleAlert size={12} /> {pathError}
              </span>
            ) : (
              <span className="mt-1 block text-[11px] text-ink-faint">
                Phải là git repo. Nếu Orca chưa biết repo này, intec sẽ chạy `orca repo add` trước khi ghi registry.
              </span>
            )}
          </div>
          <div className="block">
            <label htmlFor="project-alias-path" className="mb-1.5 block text-xs font-medium text-ink">
              Alias (tuỳ chọn)
            </label>
            <Input
              id="project-alias-path"
              value={alias}
              invalid={Boolean(aliasError)}
              onChange={(event) => setAlias(event.target.value)}
              placeholder="để trống thì lấy từ tên thư mục"
            />
            {aliasError ? <span className="mt-1 block text-xs text-danger">{aliasError}</span> : null}
          </div>
        </div>
      )}
    </Dialog>
  );
}
