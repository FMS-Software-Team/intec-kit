import { useState } from 'react';
import { FolderGit2, Plus, Search, Trash2, TriangleAlert, X } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { filterSuggestions } from '../lib/projects-filter';
import type { ProjectView, Snapshot } from '../lib/types';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Dialog } from '../components/ui/dialog';
import { useToast } from '../components/ui/toast';
import { SectionHead } from './overview';

function projectModelSummary(project: ProjectView, defaultModel: string | null): {
  overridden: boolean;
  workerModel: string | null;
  reviewModel: string | null;
} {
  const workerModel = project.runner?.model?.trim() || null;
  const reviewModel = project.review?.model?.trim() || null;
  return {
    overridden: Boolean(workerModel || reviewModel),
    workerModel: workerModel ?? defaultModel,
    reviewModel,
  };
}

interface ProjectsPageProps {
  snapshot: Snapshot;
  onAdd: (repoId?: string) => void;
  onChanged: () => void;
}

export function ProjectsPage({ snapshot, onAdd, onChanged }: ProjectsPageProps) {
  const toast = useToast();
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [repoQuery, setRepoQuery] = useState('');
  const [showNoiseRepos, setShowNoiseRepos] = useState(false);

  async function remove(name: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.removeProject(name);
      setRemoving(null);
      toast.push(`Đã xoá alias "${name}" khỏi registry`, 'info');
      onChanged();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setError(msg);
      toast.push(msg, 'error');
    } finally {
      setBusy(false);
    }
  }

  const unregistered = snapshot.suggestions.filter((s) => !s.registered);
  const repoFilter = filterSuggestions(unregistered, { query: repoQuery, showAll: showNoiseRepos });
  const defaultModel = snapshot.settings.defaults.model;

  return (
    <section className="space-y-6">
      <div>
        <SectionHead
          title="Đã đăng ký"
          count={snapshot.projects.length}
          action={
            <Button size="sm" variant="primary" onClick={() => onAdd()}>
              <Plus size={14} /> Thêm dự án
            </Button>
          }
        />
        {error ? (
          <p className="mb-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>
        ) : null}

        {snapshot.projects.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line bg-panel/60 px-4 py-8 text-center">
            <p className="text-[13px] font-medium text-ink">Registry dự án đang trống.</p>
            <p className="mt-1 text-xs text-ink-faint">
              Thêm repo từ Orca hoặc nhập đường dẫn để <code className="font-mono">/advise-dispatch</code> có alias dùng được.
            </p>
            <Button size="sm" variant="primary" className="mt-4" onClick={() => onAdd()}>
              <Plus size={14} /> Thêm dự án đầu tiên
            </Button>
          </div>
        ) : (
          <>
            <div className="hidden overflow-hidden rounded-lg border border-line bg-panel md:block">
              <table className="w-full table-fixed border-collapse text-[13px]">
                <thead>
                  <tr className="bg-panel-2/80 text-left text-xs font-medium uppercase tracking-wider text-ink-faint">
                    <th className="w-36 px-3 py-2.5">Alias</th>
                    <th className="px-3 py-2.5">Đường dẫn</th>
                    <th className="w-56 px-3 py-2.5">Model</th>
                    <th className="w-20 px-3 py-2.5">Role</th>
                    <th className="w-44 px-3 py-2.5">Trạng thái</th>
                    <th className="w-12 px-2 py-2.5 text-right" />
                  </tr>
                </thead>
                <tbody>
                  {snapshot.projects.map((project) => {
                    const modelInfo = projectModelSummary(project, defaultModel);
                    return (
                    <tr key={project.name} className="border-t border-line hover:bg-panel-2/45">
                      <td className="px-3 py-2.5 font-mono text-xs font-medium text-ink">{project.name}</td>
                      <td className="truncate px-3 py-2.5 font-mono text-xs text-ink-dim" title={project.cwd}>
                        {project.cwd}
                      </td>
                      <td className="px-3 py-2.5 text-xs">
                        <div className="flex flex-col gap-1">
                          {project.runner?.model ? (
                            <span className="truncate font-mono text-xs text-attention" title={`Ghim runner.model trong projects.yaml: ${project.runner.model}`}>
                              ghim: {project.runner.model}
                            </span>
                          ) : (
                            <span className="truncate font-mono text-xs text-ink-faint" title={modelInfo.workerModel ?? 'Chưa cấu hình'}>
                              mặc định{modelInfo.workerModel ? ` · ${modelInfo.workerModel}` : ''}
                            </span>
                          )}
                          {modelInfo.reviewModel ? (
                            <span className="truncate font-mono text-xs text-ink-dim" title={`Ghim review.model trong projects.yaml: ${modelInfo.reviewModel}`}>
                              review: {modelInfo.reviewModel}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-xs text-ink-dim">{project.role}</td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap gap-1.5">
                          {project.exists ? (
                            <Badge tone="accent">cwd ok</Badge>
                          ) : (
                            <Badge tone="danger">cwd mất</Badge>
                          )}
                          {project.inOrca ? (
                            <Badge tone="progress">Orca ok</Badge>
                          ) : (
                            <Badge tone="attention">chưa có trong Orca</Badge>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-2 text-right">
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={`Xoá ${project.name}`}
                          onClick={() => setRemoving(project.name)}
                        >
                          <Trash2 size={14} />
                        </Button>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="space-y-2.5 md:hidden">
              {snapshot.projects.map((project) => {
                const modelInfo = projectModelSummary(project, defaultModel);
                return (
                <div key={project.name} className="rounded-lg border border-line bg-panel p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-mono text-xs font-semibold text-ink">{project.name}</div>
                      <div className="mt-0.5 break-all font-mono text-xs text-ink-dim">{project.cwd}</div>
                      <div className="mt-1 break-all font-mono text-xs text-ink-faint">
                        {project.runner?.model
                          ? <span className="text-attention">ghim runner: {project.runner.model}</span>
                          : `mặc định${modelInfo.workerModel ? ` · ${modelInfo.workerModel}` : ''}`}
                        {modelInfo.reviewModel ? ` · review: ${modelInfo.reviewModel}` : ''}
                      </div>
                    </div>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Xoá ${project.name}`}
                      onClick={() => setRemoving(project.name)}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    <Badge tone="neutral">{project.role}</Badge>
                    {project.exists ? <Badge tone="accent">cwd ok</Badge> : <Badge tone="danger">cwd mất</Badge>}
                    {project.inOrca ? <Badge tone="progress">Orca ok</Badge> : <Badge tone="attention">chưa có trong Orca</Badge>}
                  </div>
                </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      <div>
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight text-ink">
            Repo Orca chưa đăng ký
            <span
              className="rounded bg-panel-2 px-1.5 py-0.5 text-xs font-medium text-ink-dim num"
              title={`${repoFilter.visible.length} hiển thị trên ${repoFilter.total} repo Orca chưa có alias`}
            >
              {repoFilter.visible.length} / {repoFilter.total}
            </span>
          </h2>

          {unregistered.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
                <Search
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint"
                />
                <input
                  value={repoQuery}
                  onChange={(event) => setRepoQuery(event.target.value)}
                  placeholder="Tìm theo tên hoặc đường dẫn"
                  aria-label="Tìm repo Orca chưa đăng ký"
                  className="h-[var(--control-h-sm)] w-full rounded-md border border-line-strong bg-sunken pl-8 pr-7 font-mono text-xs text-ink placeholder:font-sans placeholder:text-ink-faint focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent/20"
                />
                {repoQuery ? (
                  <button
                    type="button"
                    aria-label="Xoá từ khoá tìm repo"
                    onClick={() => setRepoQuery('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer rounded p-1 text-ink-faint hover:text-ink"
                  >
                    <X size={12} />
                  </button>
                ) : null}
              </div>
              <Button
                size="sm"
                variant={showNoiseRepos ? 'default' : 'ghost'}
                aria-pressed={showNoiseRepos}
                title="Hiện cả thư mục /tmp, .pi và .omp vốn không phải dự án của bạn"
                onClick={() => setShowNoiseRepos((prev) => !prev)}
              >
                {showNoiseRepos ? 'Ẩn mục hệ thống' : 'Hiện tất cả'}
              </Button>
            </div>
          ) : null}
        </div>
        {snapshot.errors.orca ? (
          <p className="mb-2 flex items-center gap-1.5 text-xs text-attention">
            <TriangleAlert size={13} /> Không đọc được danh sách repo Orca: {snapshot.errors.orca}
          </p>
        ) : null}
        <ul className="overflow-hidden rounded-lg border border-line bg-panel">
          {unregistered.length === 0 ? (
            <li className="px-3.5 py-4 text-xs text-ink-faint">Mọi repo Orca đã có alias trong registry.</li>
          ) : repoFilter.visible.length === 0 ? (
            <li className="space-y-2 px-3.5 py-4 text-xs text-ink-faint">
              {repoQuery.trim() ? (
                <p>Không repo nào khớp "{repoQuery.trim()}".</p>
              ) : (
                <p>
                  Đã ẩn {repoFilter.hidden} mục không phải dự án (thư mục /tmp, .pi, .omp).
                </p>
              )}
              {!showNoiseRepos ? (
                <Button size="sm" variant="default" onClick={() => setShowNoiseRepos(true)}>
                  Hiện tất cả
                </Button>
              ) : null}
            </li>
          ) : (
            repoFilter.visible.map((s) => (
              <li
                key={s.repoId}
                className="flex flex-wrap items-center gap-2.5 border-b border-line px-3.5 py-2.5 last:border-0"
              >
                <FolderGit2 size={15} className="shrink-0 text-ink-faint" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-ink">{s.displayName}</span>
                  <span className="block truncate font-mono text-xs text-ink-faint">{s.path}</span>
                </span>
                <Badge tone="neutral" className="font-mono">
                  {s.alias}
                </Badge>
                <Button size="sm" variant="default" onClick={() => onAdd(s.repoId)}>
                  <Plus size={13} /> Thêm
                </Button>
              </li>
            ))
          )}
        </ul>
      </div>

      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Xoá "${removing ?? ''}" khỏi registry?`}
        description="Queue và worktree Orca không bị đụng tới; chỉ alias biến mất khỏi projects.yaml."
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setRemoving(null)}>
              Giữ lại
            </Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => removing && void remove(removing)}>
              Xoá alias
            </Button>
          </>
        }
      >
        <p className="text-xs text-ink-dim">
          Todo đang chạy vẫn tiếp tục; nhưng lần sau không thể dispatch bằng alias này nữa.
        </p>
      </Dialog>
    </section>
  );
}
