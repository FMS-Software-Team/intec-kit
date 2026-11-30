import { useState } from 'react';
import { FolderGit2, Plus, Trash2, TriangleAlert } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { Snapshot } from '../lib/types';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Dialog } from '../components/ui/dialog';
import { SectionHead } from './overview';

interface ProjectsPageProps {
  snapshot: Snapshot;
  onAdd: () => void;
  onChanged: () => void;
}

export function ProjectsPage({ snapshot, onAdd, onChanged }: ProjectsPageProps) {
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function remove(name: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.removeProject(name);
      setRemoving(null);
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-6">
      <div>
        <SectionHead
          title="Dự án trong registry"
          count={snapshot.projects.length}
          action={
            <Button size="sm" variant="primary" onClick={onAdd}>
              <Plus size={13} /> Thêm dự án
            </Button>
          }
        />
        {error ? <p className="mb-2 rounded border border-danger/40 bg-danger/10 px-2 py-1.5 text-xs text-danger">{error}</p> : null}
        {snapshot.projects.length === 0 ? (
          <p className="rounded-md border border-dashed border-line px-4 py-6 text-center text-xs text-ink-faint">
            Registry trống. Thêm repo từ Orca hoặc nhập path để /advise-dispatch có alias dùng được.
          </p>
        ) : (
          <div className="overflow-hidden rounded-md border border-line">
            <table className="w-full table-fixed border-collapse text-[13px]">
              <thead>
                <tr className="bg-panel-2 text-left text-[11px] uppercase tracking-wide text-ink-faint">
                  <th className="w-40 px-2 py-1.5 font-medium">Alias</th>
                  <th className="px-2 py-1.5 font-medium">Đường dẫn</th>
                  <th className="w-20 px-2 py-1.5 font-medium">Role</th>
                  <th className="w-44 px-2 py-1.5 font-medium">Kiểm tra</th>
                  <th className="w-10 px-1 py-1.5" />
                </tr>
              </thead>
              <tbody>
                {snapshot.projects.map((project) => (
                  <tr key={project.name} className="border-t border-line/70">
                    <td className="px-2 py-1.5 font-mono text-xs text-ink">{project.name}</td>
                    <td className="truncate px-2 py-1.5 font-mono text-[11px] text-ink-dim" title={project.cwd}>
                      {project.cwd}
                    </td>
                    <td className="px-2 py-1.5 text-xs text-ink-dim">{project.role}</td>
                    <td className="px-2 py-1.5">
                      <div className="flex flex-wrap gap-1">
                        {project.exists ? (
                          <Badge className="border-accent/40 text-accent">cwd ok</Badge>
                        ) : (
                          <Badge className="border-danger/40 text-danger">cwd mất</Badge>
                        )}
                        {project.inOrca ? (
                          <Badge className="border-progress/40 text-progress">Orca ok</Badge>
                        ) : (
                          <Badge className="border-attention/40 text-attention">chưa có trong Orca</Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-1 py-1.5">
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`Xoá ${project.name}`}
                        onClick={() => setRemoving(project.name)}
                      >
                        <Trash2 size={13} />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div>
        <SectionHead title="Repo Orca chưa đăng ký" count={snapshot.suggestions.filter((s) => !s.registered).length} />
        {snapshot.errors.orca ? (
          <p className="flex items-center gap-1.5 text-xs text-attention">
            <TriangleAlert size={12} /> Không đọc được danh sách repo Orca: {snapshot.errors.orca}
          </p>
        ) : null}
        <ul className="overflow-hidden rounded-md border border-line">
          {snapshot.suggestions.filter((s) => !s.registered).length === 0 ? (
            <li className="px-3 py-3 text-xs text-ink-faint">Mọi repo Orca đã có alias trong registry.</li>
          ) : (
            snapshot.suggestions
              .filter((s) => !s.registered)
              .map((s) => (
                <li key={s.repoId} className="flex items-center gap-2 border-b border-line/60 px-2.5 py-1.5 last:border-0">
                  <FolderGit2 size={13} className="shrink-0 text-ink-faint" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs text-ink">{s.displayName}</span>
                    <span className="block truncate font-mono text-[11px] text-ink-faint">{s.path}</span>
                  </span>
                  <Badge className="font-mono">{s.alias}</Badge>
                  <Button size="sm" onClick={onAdd}>
                    Thêm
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