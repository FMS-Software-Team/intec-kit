import { useEffect, useRef, useState } from 'react';
import { FolderGit2, MoreHorizontal, Plus, Search, Trash2, TriangleAlert, X } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { effortOptions } from '../lib/efforts';
import { composeSkillSpec, splitSkillSpec } from '../lib/settings-draft';
import { filterSuggestions } from '../lib/projects-filter';
import type { ModelCache, ProjectAgentConfig, ProjectView, SkillCatalogue, Snapshot } from '../lib/types';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Combobox } from '../components/ui/combobox';
import { Dialog } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { useToast } from '../components/ui/toast';
import { SectionHead } from './overview';

interface ProjectModelFields {
  agent: string | null;
  model: string | null;
  effort: string | null;
}

/** The worker skill when neither the project nor Settings names one (server DEFAULT_SKILL). */
const DEFAULT_WORKER_SKILL = 'ak-vibe --beta';

function projectModelSummary(project: ProjectView, defaults: Snapshot['settings']['defaults']): {
  overridden: boolean;
  workerModel: string | null;
  workerInherited: ProjectModelFields;
  skillInherited: string;
} {
  const workerInherited: ProjectModelFields = {
    agent: defaults.agent?.trim() || null,
    model: defaults.model?.trim() || null,
    effort: defaults.effort?.trim() || null,
  };
  const workerModel = project.runner?.model?.trim() || null;
  return {
    overridden: Boolean(
      workerModel || project.runner?.agent?.trim() || project.runner?.effort?.trim() || project.runner?.skill?.trim(),
    ),
    workerModel: workerModel ?? workerInherited.model,
    workerInherited,
    skillInherited: defaults.skill?.trim() || DEFAULT_WORKER_SKILL,
  };
}

function ProjectActionsMenu({ projectName, onConfigure }: { projectName: string; onConfigure: () => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  return (
    <div ref={box} className="relative inline-block">
      <Button
        size="icon"
        variant="ghost"
        aria-label={`Thao tác khác cho ${projectName}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        <MoreHorizontal size={14} />
      </Button>
      {open ? (
        <div
          role="menu"
          className="absolute right-0 top-full z-20 mt-1 w-44 rounded-md border border-line-strong bg-panel p-1 shadow-[var(--shadow-overlay)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onConfigure();
            }}
            className="w-full cursor-pointer rounded px-2.5 py-1.5 text-left text-xs text-ink-dim transition-colors hover:bg-panel-2 hover:text-ink"
          >
            Cấu hình runner
          </button>
        </div>
      ) : null}
    </div>
  );
}

interface ModelGroupProps {
  idPrefix: string;
  title: string;
  inherited: ProjectModelFields;
  values: { agent: string; model: string | null; effort: string };
  onChange: (next: Partial<{ agent: string; model: string | null; effort: string }>) => void;
  onReset: () => void;
  options: { value: string; label: string; provider?: string; hint?: string }[];
  loadingModels: boolean;
}

function ModelGroup({ idPrefix, title, inherited, values, onChange, onReset, options, loadingModels }: ModelGroupProps) {
  const agentId = `${idPrefix}-agent`;
  const modelId = `${idPrefix}-model`;
  const effortId = `${idPrefix}-effort`;
  const efforts = effortOptions(values.effort);
  return (
    <section className="space-y-3 rounded-lg border border-line bg-sunken/60 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-ink">{title}</h3>
        <Button size="sm" variant="ghost" onClick={onReset}>Dùng mặc định</Button>
      </div>
      <div>
        <label htmlFor={agentId} className="mb-1.5 block text-xs font-medium text-ink">Agent</label>
        <Input
          id={agentId}
          value={values.agent}
          onChange={(event) => onChange({ agent: event.target.value })}
          placeholder={inherited.agent ? `Kế thừa: ${inherited.agent}` : 'Mặc định của agent'}
          className="font-mono"
        />
      </div>
      <div>
        <label htmlFor={modelId} className="mb-1.5 block text-xs font-medium text-ink">Model</label>
        <Combobox
          id={modelId}
          value={values.model}
          options={options}
          onChange={(model) => onChange({ model })}
          loading={loadingModels}
          placeholder={inherited.model ? `Kế thừa: ${inherited.model}` : 'Chưa đặt (dùng mặc định)'}
          clearLabel="Dùng mặc định (xoá model)"
        />
      </div>
      <div>
        <label htmlFor={effortId} className="mb-1.5 block text-xs font-medium text-ink">Effort</label>
        <select
          id={effortId}
          value={values.effort}
          onChange={(event) => onChange({ effort: event.target.value })}
          className="h-[var(--control-h)] w-full rounded-md border border-line-strong bg-sunken px-3 text-[13px] text-ink focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent/20"
        >
          {efforts.map((option) => (
            <option key={option.value} value={option.value}>
              {option.value === '' && inherited.effort ? `Mặc định · ${inherited.effort}` : option.label}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}

function buildModelPatch(
  initial: ProjectAgentConfig | undefined,
  next: { agent: string; model: string | null; effort: string; skill: string },
): Record<string, string | null> | undefined {
  const before = {
    agent: initial?.agent?.trim() ?? '',
    model: initial?.model?.trim() ?? '',
    effort: initial?.effort?.trim() ?? '',
    skill: initial?.skill?.trim() ?? '',
  };
  const after = {
    agent: next.agent.trim(),
    model: next.model?.trim() ?? '',
    effort: next.effort.trim(),
    skill: next.skill.trim(),
  };
  const patch: Record<string, string | null> = {};
  if (after.agent !== before.agent) patch.agent = after.agent || null;
  if (after.model !== before.model) patch.model = after.model || null;
  if (after.effort !== before.effort) patch.effort = after.effort || null;
  if (after.skill !== before.skill) patch.skill = after.skill || null;
  return Object.keys(patch).length ? patch : undefined;
}

interface ProjectModelDialogProps {
  project: ProjectView;
  defaults: Snapshot['settings']['defaults'];
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}

function ProjectModelDialog({ project, defaults, onClose, onSaved }: ProjectModelDialogProps) {
  const toast = useToast();
  const summary = projectModelSummary(project, defaults);
  const [workerAgent, setWorkerAgent] = useState(project.runner?.agent ?? '');
  const [workerModel, setWorkerModel] = useState<string | null>(project.runner?.model ?? null);
  const [workerEffort, setWorkerEffort] = useState(project.runner?.effort ?? '');
  const [skillName, setSkillName] = useState<string | null>(() => splitSkillSpec(project.runner?.skill).name);
  const [skillArgs, setSkillArgs] = useState(() => splitSkillSpec(project.runner?.skill).args);
  const [skillCatalogue, setSkillCatalogue] = useState<SkillCatalogue | null>(null);
  const [loadingSkills, setLoadingSkills] = useState(true);
  const [catalogue, setCatalogue] = useState<ModelCache | null>(null);
  const [loadingModels, setLoadingModels] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  // pi lists skills per directory (`<cwd>/.pi/skills`), so the catalogue is read in this project.
  useEffect(() => {
    let alive = true;
    setLoadingSkills(true);
    api.skills({ project: project.name })
      .then((next) => {
        if (alive) setSkillCatalogue(next);
      })
      .catch((e: unknown) => {
        const msg = e instanceof ApiError ? e.message : String(e);
        if (alive) {
          setSkillCatalogue({ cwd: '', fetchedAt: new Date(0).toISOString(), error: `Không đọc được /api/skills: ${msg}`, skills: [] });
        }
      })
      .finally(() => {
        if (alive) setLoadingSkills(false);
      });
    return () => {
      alive = false;
    };
  }, [project.name]);

  const skill = composeSkillSpec(skillName, skillArgs);
  const skillOptions = (skillCatalogue?.skills ?? []).map((entry) => ({
    value: entry.name,
    label: entry.name,
    provider: entry.scope,
    hint: entry.description,
  }));

  const options = (catalogue?.models ?? []).map((entry) => ({
    value: entry.ref,
    label: entry.ref,
    provider: entry.provider,
    hint: [entry.context && `context ${entry.context}`, entry.thinking ? 'thinking' : null, entry.images ? 'images' : null]
      .filter(Boolean)
      .join(' · '),
  }));

  async function save(): Promise<void> {
    setError(null);
    const runner = buildModelPatch(project.runner, { agent: workerAgent, model: workerModel, effort: workerEffort, skill });
    if (!runner) {
      onClose();
      return;
    }
    setBusy(true);
    try {
      await api.saveProjectConfig({ name: project.name, runner });
      toast.push(`Đã lưu cấu hình runner cho "${project.name}"`, 'success');
      await onSaved();
      onClose();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setError(msg);
      toast.push(msg, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Cấu hình runner cho ${project.name}`}
      description="Ghi vào projects.yaml; giữ nguyên comment và các khoá khác của dự án."
      width="min(600px, 94vw)"
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>Huỷ</Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void save()}>
            {busy ? 'Đang lưu…' : 'Lưu'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-xs text-ink-faint">Áp dụng cho lần spawn kế tiếp.</p>
        <ModelGroup
          idPrefix="project-runner"
          title="Worker (runner:)"
          inherited={summary.workerInherited}
          values={{ agent: workerAgent, model: workerModel, effort: workerEffort }}
          onChange={(next) => {
            if (next.agent !== undefined) setWorkerAgent(next.agent);
            if (next.model !== undefined) setWorkerModel(next.model);
            if (next.effort !== undefined) setWorkerEffort(next.effort);
          }}
          onReset={() => {
            setWorkerAgent('');
            setWorkerModel(null);
            setWorkerEffort('');
            setSkillName(null);
            setSkillArgs('');
          }}
          options={options}
          loadingModels={loadingModels}
        />
        <section className="space-y-2 rounded-lg border border-line bg-sunken/60 p-3.5">
          <label htmlFor="project-runner-skill" className="block text-xs font-medium text-ink">Skill (runner.skill)</label>
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)]">
            <Combobox
              id="project-runner-skill"
              value={skillName}
              options={skillOptions}
              onChange={setSkillName}
              loading={loadingSkills}
              ariaDescribedBy="project-runner-skill-help"
              placeholder={loadingSkills ? 'Đang đọc danh sách skill…' : `Kế thừa: ${summary.skillInherited}`}
              emptyLabel="Không có skill nào khớp"
              clearLabel="Dùng mặc định (xoá skill)"
            />
            <Input
              id="project-runner-skill-args"
              aria-label="Đối số của skill"
              value={skillArgs}
              onChange={(event) => setSkillArgs(event.target.value)}
              placeholder="--beta"
              disabled={!skillName}
              className="font-mono"
            />
          </div>
          {skillCatalogue?.error ? <p className="text-xs text-attention">{skillCatalogue.error}</p> : null}
          <p id="project-runner-skill-help" className="text-xs text-ink-faint">
            Worker mở đầu bằng <code className="font-mono">/skill:{skill || summary.skillInherited}</code>. Để trống thì kế thừa
            skill mặc định ở Cài đặt; <code className="font-mono">--skill</code> của todo vẫn ghi đè.
          </p>
        </section>
        {catalogue?.error ? <p className="text-xs text-attention">{catalogue.error}</p> : null}
        {error ? <p className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p> : null}
      </div>
    </Dialog>
  );
}

interface ProjectsPageProps {
  snapshot: Snapshot;
  onAdd: (repoId?: string) => void;
  onChanged: () => void;
}

export function ProjectsPage({ snapshot, onAdd, onChanged }: ProjectsPageProps) {
  const toast = useToast();
  const [removing, setRemoving] = useState<string | null>(null);
  const [configuring, setConfiguring] = useState<ProjectView | null>(null);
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
  const defaults = snapshot.settings.defaults;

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
                    const modelInfo = projectModelSummary(project, defaults);
                    return (
                    <tr key={project.name} className="border-t border-line hover:bg-panel-2/45">
                      <td className="px-3 py-2.5 font-mono text-xs font-medium text-ink">{project.name}</td>
                      <td className="truncate px-3 py-2.5 font-mono text-xs text-ink-dim" title={project.cwd}>
                        {project.cwd}
                      </td>
                      <td className="px-3 py-2.5 text-xs">
                        <button
                          type="button"
                          onClick={() => setConfiguring(project)}
                          aria-label={`Cấu hình runner cho ${project.name}`}
                          title="Bấm để cấu hình runner (model, effort, skill)"
                          className="flex w-full cursor-pointer flex-col gap-1 rounded text-left transition-colors hover:bg-panel-2/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                        >
                          {project.runner?.model ? (
                            <span className="truncate font-mono text-xs text-attention" title={`Ghim runner.model trong projects.yaml: ${project.runner.model}`}>
                              ghim: {project.runner.model}
                            </span>
                          ) : (
                            <span className="truncate font-mono text-xs text-ink-faint" title={modelInfo.workerModel ?? 'Chưa cấu hình'}>
                              mặc định{modelInfo.workerModel ? ` · ${modelInfo.workerModel}` : ''}
                            </span>
                          )}
                          {project.runner?.skill ? (
                            <span className="truncate font-mono text-xs text-ink-dim" title={`Ghim runner.skill trong projects.yaml: ${project.runner.skill}`}>
                              skill: {project.runner.skill}
                            </span>
                          ) : null}
                        </button>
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
                      <td className="px-2 py-2">
                        <div className="flex items-center justify-end gap-0.5">
                          <ProjectActionsMenu projectName={project.name} onConfigure={() => setConfiguring(project)} />
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={`Xoá ${project.name}`}
                            onClick={() => setRemoving(project.name)}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="space-y-2.5 md:hidden">
              {snapshot.projects.map((project) => {
                const modelInfo = projectModelSummary(project, defaults);
                return (
                <div key={project.name} className="rounded-lg border border-line bg-panel p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-mono text-xs font-semibold text-ink">{project.name}</div>
                      <div className="mt-0.5 break-all font-mono text-xs text-ink-dim">{project.cwd}</div>
                      <button
                        type="button"
                        onClick={() => setConfiguring(project)}
                        aria-label={`Cấu hình runner cho ${project.name}`}
                        title="Bấm để cấu hình runner (model, effort, skill)"
                        className="mt-1 block w-full cursor-pointer break-all rounded text-left font-mono text-xs text-ink-faint transition-colors hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                      >
                        {project.runner?.model
                          ? <span className="text-attention">ghim runner: {project.runner.model}</span>
                          : `mặc định${modelInfo.workerModel ? ` · ${modelInfo.workerModel}` : ''}`}
                        {project.runner?.skill ? ` · skill: ${project.runner.skill}` : ''}
                      </button>
                    </div>
                    <div className="flex items-center gap-0.5">
                      <ProjectActionsMenu projectName={project.name} onConfigure={() => setConfiguring(project)} />
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`Xoá ${project.name}`}
                        onClick={() => setRemoving(project.name)}
                      >
                        <Trash2 size={14} />
                      </Button>
                    </div>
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

      {configuring ? (
        <ProjectModelDialog
          key={configuring.name}
          project={configuring}
          defaults={defaults}
          onClose={() => setConfiguring(null)}
          onSaved={onChanged}
        />
      ) : null}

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
