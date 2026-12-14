import { useEffect, useState } from 'react';
import {
  AlertTriangle, Archive, Check, CheckCircle2, CircleDashed, Copy, ExternalLink, Eye, EyeOff, FileText, Loader2, RefreshCw, Send, ShieldAlert, X,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { jiraKey } from '../lib/dashboard';
import { contextLabel, copyText, relative } from '../lib/format';
import {
  TONE_BG, TONE_CLASS, blockedReasonLabel, previewPhaseTone, previewStatusLabel, statusOf,
} from '../lib/status';
import type {
  PreviewData, RunState, TodoPreviewAccessResponse, TodoPreviewLogResponse, TodoReview, TodoView,
} from '../lib/types';
import { cn } from '../lib/cn';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { MarkdownView } from './ui/markdown';
import { useToast } from './ui/toast';
import { ModelRef } from './model-ref';

interface DrawerProps {
  todo: TodoView | null;
  /** The whole queue, so the approve dialog can name the todos this one unlocks. */
  todos: TodoView[];
  onClose: () => void;
  onRefresh: () => void;
}

const CHECK_ICON = {
  completed: <CheckCircle2 size={13} className="text-accent" />,
  in_progress: <Loader2 size={13} className="animate-spin text-progress" />,
  pending: <CircleDashed size={13} className="text-ink-faint" />,
} as const;

export function TodoDrawer({ todo, todos, onClose, onRefresh }: DrawerProps) {
  const toast = useToast();
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [confirmForceClose, setConfirmForceClose] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [request, setRequest] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [unlocked, setUnlocked] = useState<{ id: number; name: string }[] | null>(null);
  const [previewAccess, setPreviewAccess] = useState<TodoPreviewAccessResponse | null>(null);
  const [previewAccessBusy, setPreviewAccessBusy] = useState(false);
  const [previewAccessError, setPreviewAccessError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [logRound, setLogRound] = useState<number | undefined>(undefined);
  const [logData, setLogData] = useState<TodoPreviewLogResponse | null>(null);
  const [logBusy, setLogBusy] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);

  const todoId = todo?.id ?? null;

  useEffect(() => {
    setConfirmApprove(false);
    setConfirmCancel(false);
    setConfirmClose(false);
    setConfirmForceClose(false);
    setCloseError(null);
    setError(null);
    setUnlocked(null);
    setRequest('');
    setSending(false);
    setPreviewAccess(null);
    setPreviewAccessBusy(false);
    setPreviewAccessError(null);
    setShowPassword(false);
    setLogOpen(false);
    setLogRound(undefined);
    setLogData(null);
    setLogBusy(false);
    setLogError(null);
  }, [todoId]);

  if (!todo) return null;
  const status = statusOf(todo);
  const run = todo.run;
  const preview = todo.preview;
  const previewUrl = preview?.previewUrl ?? todo.previewUrl ?? null;
  const hasPreview = Boolean(preview || previewUrl);
  const isSharedTestDb = todo.dbState === 'shared' || (hasPreview && todo.dbState !== 'isolated');
  const tokens = contextLabel(run?.tokens ?? null);
  const tokenPercent =
    run?.tokens && run.tokens.contextWindow > 0
      ? Math.min(100, Math.round((run.tokens.used / run.tokens.contextWindow) * 100))
      : null;
  const dependents = todos.filter((item) => item.after.includes(todo.id));
  const canSend = (
    todo.state === 'done'
    || todo.state === 'failed'
    || (todo.state === 'work-done' && preview?.phase === 'fixing')
  ) && Boolean(todo.worktreePath);
  const canRetry = todo.state === 'failed' || (todo.state === 'blocked' && Boolean(preview));
  const canCancel = ['ready', 'failed', 'blocked', 'done'].includes(todo.state)
    || (Boolean(preview) && todo.state !== 'approved' && todo.state !== 'cancelled');
  // Closing is for a settled todo that still owns a worktree; Orca does the removal.
  const closePaths = [todo.worktreePath, ...(todo.worktrees ?? [])]
    .filter((worktree): worktree is string => Boolean(worktree));
  const canClose = ['done', 'approved', 'cancelled'].includes(todo.state) && closePaths.length > 0;
  const configuredModel = run?.configuredModel ?? todo.runner?.model ?? todo.model;
  const actualModel = run?.model ?? null;
  const modelDrift = Boolean(configuredModel && actualModel && configuredModel !== actualModel);
  const key = jiraKey(todo);
  const handoffPattern = todo.worktreePath ? `${todo.worktreePath}/plans/reports/handoff-*.md` : null;

  async function copy(label: string, value: string): Promise<void> {
    try {
      await copyText(value);
      toast.push(`Đã chép ${label}`, 'info');
    } catch (e) {
      toast.push(e instanceof Error ? e.message : 'Không chép được', 'error');
    }
  }

  async function act(action: 'approve' | 'cancel' | 'retry'): Promise<void> {
    if (!todo) return;
    setBusy(true);
    setError(null);
    try {
      if (action === 'approve') {
        const result = await api.approve(todo.id);
        setUnlocked(result.unlocked);
        setConfirmApprove(false);
        toast.push(
          result.unlocked.length > 0
            ? `Đã duyệt #${todo.id} và mở khoá ${result.unlocked.length} todo`
            : `Đã duyệt #${todo.id}`,
          'success',
        );
      } else if (action === 'cancel') {
        await api.cancel(todo.id);
        setConfirmCancel(false);
        toast.push(`Đã huỷ #${todo.id}`, 'info');
      } else {
        await api.retry(todo.id);
        toast.push(`Đã đưa #${todo.id} về hàng đợi chạy lại`, 'success');
      }
      onRefresh();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setError(msg);
      toast.push(msg, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function closeWorktrees(force: boolean): Promise<void> {
    if (!todo) return;
    setBusy(true);
    setCloseError(null);
    try {
      const result = await api.close(todo.id, { force });
      setConfirmClose(false);
      setConfirmForceClose(false);
      toast.push(
        result.unlocked.length > 0
          ? `Đã đóng #${todo.id}, xoá ${result.removed.length} worktree và mở khoá ${result.unlocked.length} todo`
          : `Đã đóng #${todo.id}, xoá ${result.removed.length} worktree`,
        'success',
      );
      onRefresh();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setCloseError(msg);
      const details = e instanceof ApiError ? e.details : undefined;
      // A partial close already removed some worktrees, so the list must redraw before the retry.
      if (Array.isArray(details?.removed) && details.removed.length > 0) onRefresh();
      // Orca refused over local work: offer the force pass only then, never by default.
      if (details?.uncommitted === true && !force) {
        setConfirmClose(false);
        setConfirmForceClose(true);
      } else {
        toast.push(msg, 'error');
      }
    } finally {
      setBusy(false);
    }
  }

  async function send(): Promise<void> {
    if (!todo) return;
    const text = request.trim();
    if (!text) return;
    setSending(true);
    setError(null);
    try {
      await api.send(todo.id, text);
      setRequest('');
      toast.push(`Đã giao việc tiếp cho #${todo.id}; worker chạy lại`, 'success');
      onRefresh();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setError(msg);
      toast.push(msg, 'error');
    } finally {
      setSending(false);
    }
  }

  async function handleOpenPreview(): Promise<void> {
    if (!todo) return;
    setPreviewAccessBusy(true);
    setPreviewAccessError(null);
    setShowPassword(false);
    try {
      const access = await api.previewAccess(todo.id);
      setPreviewAccess(access);
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setPreviewAccessError(msg);
      toast.push(msg, 'error');
    } finally {
      setPreviewAccessBusy(false);
    }
  }

  async function loadPreviewLog(round?: number): Promise<void> {
    if (!todo) return;
    setLogBusy(true);
    setLogError(null);
    setLogRound(round);
    try {
      const data = await api.previewLog(todo.id, round);
      setLogData(data);
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      setLogError(msg);
    } finally {
      setLogBusy(false);
    }
  }

  function handleToggleLog(): void {
    const nextOpen = !logOpen;
    setLogOpen(nextOpen);
    if (nextOpen && !logData && !logBusy) {
      void loadPreviewLog(logRound);
    }
  }

  function copySummaryMarkdown(): void {
    if (!todo) return;
    const lines = [
      `# Todo #${todo.id}: ${todo.name}`,
      `- State: ${todo.state} (${status.label})`,
      `- Projects: ${todo.projects.join(', ')}`,
      `- Configured model: ${configuredModel ?? 'unconfigured'}`,
      `- Actual model: ${actualModel ?? 'n/a'}`,
      ...(todo.branch ? [`- Branch: ${todo.branch}`] : []),
      ...(todo.worktreePath ? [`- Worktree: ${todo.worktreePath}`] : []),
      ...(todo.error ? [`- Error: ${todo.error}`] : []),
      '',
      '## Brief',
      todo.brief,
      ...(run?.report
        ? [
            '',
            `## Report (${run.report.status})`,
            run.report.summary,
            ...run.report.doneMeans.map((d) => `- [${d.ok ? 'x' : ' '}] ${d.item}`),
          ]
        : []),
    ];
    void copy('tóm tắt Markdown', lines.join('\n'));
  }

  function modelBadge() {
    if (!configuredModel) return <Badge tone="neutral">Mặc định agent</Badge>;
    if (modelDrift) return <Badge tone="neutral">Đã đổi model</Badge>;
    if (actualModel) return <Badge tone="accent">Khớp cấu hình</Badge>;
    return <Badge tone="neutral">Đã gán</Badge>;
  }

  const completedChecks = run ? run.checklist.filter((item) => item.status === 'completed').length : 0;

  return (
    <>
      <Dialog
        open={Boolean(todo)}
        onClose={onClose}
        side="right"
        title={`#${todo.id} · ${todo.name}`}
        description={`${todo.projects.join(', ')}${todo.branch ? ` · ${todo.branch}` : ''}`}
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2">
              {todo.state === 'done' ? (
                <Button variant="primary" size="sm" disabled={busy} onClick={() => setConfirmApprove(true)}>
                  <Check size={13} /> Duyệt
                </Button>
              ) : null}
              {canRetry ? (
                <Button variant="primary" size="sm" disabled={busy} onClick={() => void act('retry')}>
                  Thử lại
                </Button>
              ) : null}
              {canCancel ? (
                <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirmCancel(true)}>
                  <X size={13} /> Huỷ
                </Button>
              ) : null}
              {canClose ? (
                <Button variant="default" size="sm" disabled={busy} onClick={() => setConfirmClose(true)}>
                  <Archive size={13} /> Đóng worktree
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" onClick={copySummaryMarkdown}>
                <Copy size={12} /> Chép tóm tắt
              </Button>
            </div>
            <span className="text-xs text-ink-faint num">
              Cập nhật {relative(run?.updatedAt ?? todo.createdAt)}
            </span>
          </div>
        }
      >
        <div className="space-y-5">
          <section className={cn('flex items-start gap-2.5 rounded-lg border px-3 py-2.5', TONE_BG[status.tone])}>
            <status.Icon size={15} className={cn('mt-0.5 shrink-0', TONE_CLASS[status.tone])} />
            <div className="min-w-0">
              <div className={cn('text-xs font-semibold', TONE_CLASS[status.tone])}>{status.label}</div>
              {status.hint ? <div className="mt-0.5 text-xs text-ink-dim">{status.hint}</div> : null}
              {todo.error ? <div className="mt-1 text-xs text-danger">{todo.error}</div> : null}
            </div>
          </section>

          {todo.notifyError ? (
            <section className="rounded-lg border border-attention/40 bg-attention/10 px-3 py-2.5 text-xs">
              <div className="flex items-center gap-1.5 font-semibold text-attention">
                <AlertTriangle size={13} className="shrink-0" />
                {todo.notifyGaveUp ? 'Đã bỏ báo chat openmausbot' : 'Không báo được chat openmausbot'}
              </div>
              <p className="mt-1 break-words text-ink-dim">{todo.notifyError}</p>
              <p className="mt-1 text-xs text-ink-faint num">
                Đã thử {todo.notifyAttempts ?? 0} lần
                {todo.lastNotifyAt ? ` · lần cuối ${relative(todo.lastNotifyAt)}` : ''}
                {todo.notifyThread ? ` · thread ${todo.notifyThread}` : ''}
              </p>
              {todo.notifyGaveUp ? (
                <p className="mt-1 text-xs text-ink-faint">
                  Hết lượt thử nên queue không gửi lại. Xử lý thread rồi xoá
                  {' '}<code className="font-mono">notifyGaveUp</code> khỏi todo trong
                  {' '}<code className="font-mono">~/.config/intec/todos.yaml</code> nếu muốn báo lại.
                </p>
              ) : null}
            </section>
          ) : null}

          {error ? (
            <p className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>
          ) : null}
          {unlocked && unlocked.length > 0 ? (
            <p className="rounded-md border border-accent/40 bg-accent/10 px-3 py-2 text-xs text-accent">
              Đã mở khoá: {unlocked.map((item) => `#${item.id} ${item.name}`).join(' · ')}
            </p>
          ) : null}

          {hasPreview ? (
            <PreviewSection
              preview={preview}
              previewUrl={previewUrl}
              basicAuthUser={todo.basicAuthUser ?? null}
              isSharedTestDb={isSharedTestDb}
              previewAccess={previewAccess}
              previewAccessBusy={previewAccessBusy}
              previewAccessError={previewAccessError}
              showPassword={showPassword}
              onOpenPreview={() => void handleOpenPreview()}
              onToggleShowPassword={() => setShowPassword((prev) => !prev)}
              onCopy={(label, value) => void copy(label, value)}
              logOpen={logOpen}
              logData={logData}
              logBusy={logBusy}
              logError={logError}
              logRound={logRound}
              onToggleLog={handleToggleLog}
              onRefreshLog={(round) => void loadPreviewLog(round)}
            />
          ) : null}

          <section className="rounded-lg border border-line bg-sunken p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-medium uppercase tracking-wider text-ink-faint">
                Chính sách Model
              </span>
              {modelBadge()}
            </div>
            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <div>
                <div className="text-xs text-ink-faint">Model cấu hình</div>
                {configuredModel ? (
                  <ModelRef value={configuredModel} className="text-ink" />
                ) : (
                  <div className="truncate font-mono text-ink">Chưa đặt (mặc định của agent)</div>
                )}
              </div>
              <div>
                <div className="text-xs text-ink-faint">Model thực tế</div>
                {actualModel ? (
                  <ModelRef
                    value={actualModel}
                    className={cn('font-mono', modelDrift ? 'text-attention' : 'text-ink-dim')}
                  />
                ) : (
                  <div className="truncate font-mono text-ink-dim">Chưa ghi nhận</div>
                )}
              </div>
            </div>
          </section>

          <section className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs">
            <Field label="Effort">{run?.effort ?? todo.runner?.effort ?? todo.effort ?? 'mặc định'}</Field>
            <Field label="Runner">
              <Badge tone="accent">{run?.runner ?? todo.agent}</Badge>
            </Field>
            <Field label="Orca session">
              <span className="font-mono text-xs">{todo.orcaSessionId ?? 'Chưa có'}</span>
            </Field>
            <Field label="Bắt đầu">
              <span className="num">{relative(run?.startedAt ?? todo.createdAt)}</span>
            </Field>
            <div className="col-span-2">
              <div className="flex items-center justify-between text-xs uppercase tracking-wider text-ink-faint">
                <span>Token / context</span>
                <span className="font-mono text-ink-dim num">{tokens ?? 'Chưa có'}</span>
              </div>
              {tokenPercent === null ? null : (
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-sunken">
                  <div
                    className={cn(
                      'h-full rounded-full transition-[width] duration-200',
                      tokenPercent > 85 ? 'bg-attention' : 'bg-accent',
                    )}
                    style={{ width: `${tokenPercent}%` }}
                  />
                </div>
              )}
            </div>
            <div className="col-span-2">
              <div className="flex items-center justify-between text-xs uppercase tracking-wider text-ink-faint">
                <span>Worktree chính</span>
                {todo.worktreePath ? (
                  <button
                    type="button"
                    onClick={() => void copy('đường dẫn worktree', todo.worktreePath!)}
                    className="inline-flex cursor-pointer items-center gap-1 text-xs normal-case text-ink-dim hover:text-accent"
                  >
                    <Copy size={11} /> Chép
                  </button>
                ) : null}
              </div>
              <div className="mt-0.5 break-all font-mono text-xs text-ink-dim">
                {todo.worktreePath ?? 'Chưa tạo'}
              </div>
            </div>
            {todo.worktrees?.length ? (
              <div className="col-span-2">
                <div className="text-xs uppercase tracking-wider text-ink-faint">Worktree phụ</div>
                <div className="mt-0.5 break-all font-mono text-xs text-ink-dim">
                  {todo.worktrees.join(', ')}
                </div>
              </div>
            ) : null}
          </section>

          <section>
            <SectionTitle>Liên kết &amp; lệnh</SectionTitle>
            <div className="space-y-2 rounded-lg border border-line bg-sunken px-3 py-2.5 text-xs">
              {key ? (
                <CopyRow label="Jira" value={key} mono onCopy={() => void copy('mã Jira', key)} />
              ) : null}
              {todo.prUrl ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs uppercase tracking-wider text-ink-faint">Pull request</span>
                  <a
                    href={todo.prUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 truncate font-mono text-xs text-accent underline-offset-2 hover:underline"
                  >
                    {todo.prUrl}
                  </a>
                </div>
              ) : null}
              {handoffPattern ? (
                <CopyRow
                  label="Báo cáo bàn giao"
                  value={handoffPattern}
                  mono
                  onCopy={() => void copy('đường dẫn handoff', handoffPattern)}
                />
              ) : null}
              {todo.branch ? (
                <CopyRow label="Branch" value={todo.branch} mono onCopy={() => void copy('tên branch', todo.branch!)} />
              ) : null}
              {todo.worktreePath ? (
                <CopyRow
                  label="Worktree"
                  value={todo.worktreePath}
                  mono
                  onCopy={() => void copy('đường dẫn worktree', todo.worktreePath!)}
                />
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
                <span className="text-xs uppercase tracking-wider text-ink-faint">Lệnh cho todo này</span>
                <div className="flex flex-wrap gap-1">
                  <Button size="sm" variant="ghost" onClick={() => void copy('lệnh approve', `intec todo approve ${todo.id}`)}>
                    <Copy size={11} /> approve
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void copy('lệnh show', `intec todo show ${todo.id}`)}>
                    <Copy size={11} /> show
                  </Button>
                </div>
              </div>
              <p className="text-xs text-ink-faint">
                Link mở trong tab mới; lệnh chép vào clipboard để dán vào terminal.
              </p>
            </div>
          </section>

          {run?.lastActivity ? (            <section>
              <SectionTitle>Hoạt động cuối</SectionTitle>
              <p className="rounded-md border border-line bg-sunken px-3 py-2 text-xs text-ink-dim">
                <span className="font-mono text-xs text-accent">{run.lastActivity.type}</span> · {run.lastActivity.label} ·{' '}
                <span className="num text-ink-faint">{relative(run.lastActivity.at)}</span>
              </p>
            </section>
          ) : null}

          {run && run.checklist.length > 0 ? (
            <section>
              <SectionTitle>
                Checklist của agent ({completedChecks}/{run.checklist.length})
              </SectionTitle>
              <div className="mb-2 h-1.5 overflow-hidden rounded-full bg-sunken">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-200"
                  style={{ width: `${Math.round((completedChecks / run.checklist.length) * 100)}%` }}
                />
              </div>
              <ul className="space-y-1.5">
                {run.checklist.map((item) => (
                  <li key={item.key} className="flex items-start gap-2 text-xs">
                    <span className="mt-0.5 shrink-0">{CHECK_ICON[item.status] ?? CHECK_ICON.pending}</span>
                    <span className={item.status === 'completed' ? 'text-ink-faint line-through' : 'text-ink-dim'}>
                      {item.subject}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section>
            <SectionTitle>Báo cáo kết thúc</SectionTitle>
            <ReportBlock run={run} />
          </section>

          {todo.review ? (
            <section>
              <SectionTitle>Trao đổi review ({todo.review.messages.length})</SectionTitle>
              <ReviewBlock review={todo.review} reviewRun={todo.reviewRun} />
            </section>
          ) : null}

          {canSend ? (
            <section>
              <SectionTitle>Giao thêm việc</SectionTitle>
              <div className="space-y-2 rounded-lg border border-line bg-sunken p-3">
                <textarea
                  value={request}
                  onChange={(event) => setRequest(event.target.value)}
                  rows={3}
                  placeholder="Yêu cầu chỉnh sửa hoặc việc tiếp theo cho worker…"
                  className="w-full resize-y rounded-md border border-line bg-panel px-2.5 py-2 text-xs text-ink placeholder:text-ink-faint"
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-ink-faint">
                    Worker cũ nhận qua terminal của nó, hoặc một agent mới chạy tiếp trong worktree này.
                  </span>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={sending || !request.trim()}
                    onClick={() => void send()}
                  >
                    {sending ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />} Gửi &amp; chạy lại
                  </Button>
                </div>
              </div>
            </section>
          ) : null}

          {todo.followUps?.length ? (
            <section>
              <SectionTitle>Việc đã giao thêm ({todo.followUps.length})</SectionTitle>
              <ul className="space-y-1.5">
                {todo.followUps.map((followUp, index) => (
                  <li
                    key={`${followUp.at}-${index}`}
                    className="rounded-md border border-line bg-sunken px-3 py-2 text-xs"
                  >
                    <div className="mb-1 flex items-center gap-2 text-xs text-ink-faint">
                      <Badge tone="neutral">{followUp.via === 'terminal' ? 'terminal' : 'agent mới'}</Badge>
                      <span className="num">{relative(followUp.at)}</span>
                    </div>
                    <p className="whitespace-pre-wrap text-ink-dim">{followUp.text}</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {run && run.violations.length > 0 ? (
            <section>
              <SectionTitle>Guard đã chặn ({run.violations.length})</SectionTitle>
              <ul className="space-y-1.5">
                {run.violations.map((violation, index) => (
                  <li
                    key={`${violation.at}-${index}`}
                    className="rounded-md border border-danger/35 bg-danger/8 px-3 py-2 text-xs"
                  >
                    <span className="font-mono font-semibold text-danger">{violation.tool}</span> · {violation.reason}
                    <div className="mt-0.5 break-all font-mono text-ink-faint">{violation.path}</div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section>
            <SectionTitle>Brief</SectionTitle>
            <div className="rounded-lg border border-line bg-sunken px-3 py-2.5">
              <MarkdownView text={todo.brief} />
            </div>
          </section>
        </div>
      </Dialog>

      <Dialog
        open={confirmApprove}
        onClose={() => setConfirmApprove(false)}
        title={`Duyệt todo #${todo.id}?`}
        description="Duyệt chỉ đánh dấu todo đã review và merge; worktree vẫn được xoá bằng Orca."
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmApprove(false)}>
              Chưa
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void act('approve')}>
              Đã merge, duyệt
            </Button>
          </>
        }
      >
        <p className="text-xs text-ink-dim">
          Duyệt #{todo.id} sẽ mở khoá các todo đang chờ nó:
        </p>
        <ul className="mt-2 space-y-1.5 text-xs">
          {dependents.length === 0 ? (
            <li className="text-ink-faint">Không có todo nào đang chờ #{todo.id}.</li>
          ) : (
            dependents.map((item) => (
              <li key={item.id} className="flex items-center gap-2">
                <Badge tone="neutral">#{item.id}</Badge>
                <span className="text-ink-dim">{item.name}</span>
              </li>
            ))
          )}
        </ul>
      </Dialog>

      <Dialog
        open={confirmClose}
        onClose={() => setConfirmClose(false)}
        title={`Đóng worktree của #${todo.id}?`}
        description="Orca sẽ xoá worktree và nhánh local đã merge của todo này."
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmClose(false)}>
              Giữ lại
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void closeWorktrees(false)}>
              Đóng worktree
            </Button>
          </>
        }
      >
        <p className="text-xs text-ink-dim">
          Các worktree sẽ bị xoá khỏi Orca; nhánh local chỉ bị xoá khi Orca chứng minh được nhánh đã merge.
        </p>
        <ul className="mt-2 space-y-1.5 text-xs">
          {closePaths.map((path) => (
            <li key={path} className="break-all rounded-md border border-line bg-sunken px-2.5 py-1.5 font-mono text-ink-dim">
              {path}
            </li>
          ))}
        </ul>
        {dependents.length > 0 && todo.state === 'done' ? (
          <p className="mt-2 text-xs text-ink-faint">
            Đóng cũng duyệt todo này, mở khoá {dependents.length} todo đang chờ nó.
          </p>
        ) : null}
        {closeError ? <p className="mt-2 text-xs text-danger">{closeError}</p> : null}
      </Dialog>

      <Dialog
        open={confirmForceClose}
        onClose={() => setConfirmForceClose(false)}
        title="Worktree còn thay đổi chưa commit"
        description="Orca từ chối xoá vì worktree còn thay đổi chưa commit hoặc chưa track."
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmForceClose(false)}>
              Để sau
            </Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => void closeWorktrees(true)}>
              Vẫn xoá, mất phần chưa commit
            </Button>
          </>
        }
      >
        <p className="text-xs text-danger">
          Xoá cưỡng bức sẽ bỏ toàn bộ thay đổi và file chưa track trong các worktree dưới đây. Không hoàn tác được.
        </p>
        <ul className="mt-2 space-y-1.5 text-xs">
          {closePaths.map((path) => (
            <li key={path} className="break-all rounded-md border border-line bg-sunken px-2.5 py-1.5 font-mono text-ink-dim">
              {path}
            </li>
          ))}
        </ul>
      </Dialog>

      <Dialog
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        title={`Huỷ todo #${todo.id}?`}
        description="Todo chuyển sang cancelled và các todo phụ thuộc sẽ bị chặn."
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmCancel(false)}>
              Giữ lại
            </Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => void act('cancel')}>
              Huỷ todo
            </Button>
          </>
        }
      >
        <p className="text-xs text-ink-dim">{todo.name}</p>
      </Dialog>
    </>
  );
}

function reviewTone(state: TodoReview['state']): 'accent' | 'danger' | 'progress' | 'neutral' {
  if (state === 'agreed') return 'accent';
  if (state === 'blocked') return 'danger';
  // `idle` is a review that is not happening: a settled todo, or one that never ran.
  if (state === 'queued' || state === 'running') return 'progress';
  return 'neutral';
}

function reviewLabel(state: TodoReview['state'], attempt: number): string {
  if (state === 'agreed') return 'Đã thống nhất';
  if (state === 'blocked') return 'Dừng, cần người xem';
  if (state === 'running') return 'Đang trao đổi';
  if (state === 'queued') return 'Chờ review';
  return attempt > 0 ? 'Đã đóng' : 'Chưa chạy';
}

function ReviewBlock({ review, reviewRun }: { review: TodoReview; reviewRun?: RunState | null }) {
  const tone = reviewTone(review.state);
  const label = reviewLabel(review.state, review.attempt);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge tone={tone}>{label}</Badge>
        <span className="text-ink-faint num">{review.round} lượt</span>
        <span className="text-ink-faint num">attempt {review.attempt}</span>
        {reviewRun?.configuredModel ? (
          <span className="font-mono text-xs text-ink-faint">reviewer {reviewRun.configuredModel}</span>
        ) : null}
      </div>
      {review.logPath ? (
        <p className="truncate font-mono text-xs text-ink-faint" title={review.logPath}>
          log {review.logPath}{review.pid === undefined ? '' : ` · pid ${review.pid}`}
        </p>
      ) : null}
      {review.state === 'blocked' && review.error ? (
        <p className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{review.error}</p>
      ) : null}
      {review.messages.length === 0 ? (
        <p className="text-xs text-ink-faint">Chưa có tin nào.</p>
      ) : (
        <ul className="space-y-1.5">
          {review.messages.map((mail, index) => (
            <li
              key={`${mail.at}-${index}`}
              className="rounded-md border border-line bg-sunken px-3 py-2 text-xs"
            >
              <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-ink-faint">
                <Badge tone={mail.from === 'reviewer' ? 'progress' : 'neutral'}>{mail.from}</Badge>
                <span className="font-mono text-accent">{mail.kind}</span>
                {mail.blocking === undefined ? null : (
                  <Badge tone={mail.blocking > 0 ? 'danger' : 'accent'}>{mail.blocking} blocking</Badge>
                )}
                <span className="num" title={mail.at}>{relative(mail.at)}</span>
              </div>
              <p className="whitespace-pre-wrap text-ink-dim">{mail.text}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ReportBlock({ run }: { run: RunState | null }) {
  if (!run?.report) {
    if (run?.reportMissing || run?.phase === 'unreported') {
      return (
        <p className="flex items-center gap-1.5 text-xs text-attention">
          <ShieldAlert size={13} /> Agent kết thúc mà không gọi intec_report.
        </p>
      );
    }
    return <p className="text-xs text-ink-faint">Chưa có báo cáo.</p>;
  }
  const { report } = run;
  return (
    <div className="space-y-2 rounded-lg border border-line bg-sunken px-3 py-2.5">
      <div className="flex items-center gap-2 text-xs">
        {report.status === 'done' ? (
          <CheckCircle2 size={14} className="text-accent" />
        ) : (
          <AlertTriangle size={14} className="text-danger" />
        )}
        <span className={report.status === 'done' ? 'font-medium text-accent' : 'font-medium text-danger'}>
          {report.status === 'done' ? 'Hoàn thành' : 'Thất bại'}
        </span>
        <span className="text-ink-faint num">· {relative(report.reportedAt)}</span>
      </div>
      {report.summary ? <MarkdownView text={report.summary} /> : null}
      {report.doneMeans.length > 0 ? (
        <ul className="space-y-1 pt-1">
          {report.doneMeans.map((entry, index) => (
            <li key={`${entry.item}-${index}`} className="flex items-start gap-2 text-xs">
              {entry.ok ? (
                <Check size={13} className="mt-0.5 shrink-0 text-accent" />
              ) : (
                <X size={13} className="mt-0.5 shrink-0 text-danger" />
              )}
              <span className={entry.ok ? 'text-ink-dim' : 'text-danger'}>{entry.item}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function CopyRow({
  label, value, mono = false, onCopy,
}: {
  label: string;
  value: string;
  mono?: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="shrink-0 text-xs uppercase tracking-wider text-ink-faint">{label}</span>
      <span className={cn('min-w-0 flex-1 truncate text-right text-ink-dim', mono && 'font-mono text-xs')} title={value}>
        {value}
      </span>
      <button
        type="button"
        onClick={onCopy}
        aria-label={`Chép ${label.toLowerCase()}`}
        title={`Chép ${label.toLowerCase()}`}
        className="shrink-0 cursor-pointer rounded p-1 text-ink-faint transition-colors hover:bg-panel-2 hover:text-accent"
      >
        <Copy size={11} />
      </button>
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="mb-1.5 text-xs font-medium uppercase tracking-wider text-ink-faint">{children}</h3>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-xs uppercase tracking-wider text-ink-faint">{label}</div>
      <div className="mt-0.5 truncate text-xs text-ink-dim">{children}</div>
    </div>
  );
}

interface PreviewSectionProps {
  preview?: PreviewData;
  previewUrl: string | null;
  basicAuthUser: string | null;
  isSharedTestDb: boolean;
  previewAccess: TodoPreviewAccessResponse | null;
  previewAccessBusy: boolean;
  previewAccessError: string | null;
  showPassword: boolean;
  onOpenPreview: () => void;
  onToggleShowPassword: () => void;
  onCopy: (label: string, value: string) => void;
  logOpen: boolean;
  logData: TodoPreviewLogResponse | null;
  logBusy: boolean;
  logError: string | null;
  logRound?: number;
  onToggleLog: () => void;
  onRefreshLog: (round?: number) => void;
}

function phaseBadgeTone(tone: 'attention' | 'progress' | 'ok' | 'danger' | 'muted'): 'neutral' | 'accent' | 'attention' | 'progress' | 'danger' {
  if (tone === 'ok') return 'accent';
  if (tone === 'muted') return 'neutral';
  return tone;
}

function PreviewSection({
  preview,
  previewUrl,
  basicAuthUser,
  isSharedTestDb,
  previewAccess,
  previewAccessBusy,
  previewAccessError,
  showPassword,
  onOpenPreview,
  onToggleShowPassword,
  onCopy,
  logOpen,
  logData,
  logBusy,
  logError,
  logRound,
  onToggleLog,
  onRefreshLog,
}: PreviewSectionProps) {
  const phaseLabel = preview ? previewStatusLabel(preview) : 'Preview';
  const phaseTone = preview ? phaseBadgeTone(previewPhaseTone(preview.phase)) : 'progress';
  const maxRounds = preview?.maxRounds ?? 3;
  const roundDisplay = preview ? `${Math.min(preview.round + 1, maxRounds)}/${maxRounds}` : null;
  const availableRounds = preview && preview.round > 1
    ? Array.from({ length: preview.round }, (_, idx) => idx + 1)
    : [];

  return (
    <section className="space-y-3 rounded-lg border border-line bg-sunken p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium uppercase tracking-wider text-ink-faint">
            Docker Preview
          </span>
          {preview ? <Badge tone={phaseTone}>{phaseLabel}</Badge> : null}
          {roundDisplay ? (
            <Badge tone="neutral" className="num">
              Vòng {roundDisplay}
            </Badge>
          ) : null}
        </div>
        {isSharedTestDb ? (
          <Badge tone="attention" data-testid="preview-test-data-warning">
            <AlertTriangle size={11} /> dữ liệu test, không phải môi trường thật
          </Badge>
        ) : null}
      </div>

      {preview?.blockedReason ? (
        <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
          <div className="font-semibold">{blockedReasonLabel(preview.blockedReason)}</div>
          {preview.blockedMessage ? <p className="mt-0.5 text-ink-dim">{preview.blockedMessage}</p> : null}
        </div>
      ) : null}

      {previewUrl ? (
        <div className="space-y-2 rounded-md border border-line bg-panel px-3 py-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-xs uppercase tracking-wider text-ink-faint">URL Preview</div>
              <div className="mt-0.5 truncate font-mono text-xs text-ink-dim" title={previewUrl}>
                {previewUrl}
              </div>
              {basicAuthUser ? (
                <div className="mt-0.5 text-xs text-ink-faint">
                  Tài khoản: <code className="font-mono text-ink-dim">{basicAuthUser}</code>
                </div>
              ) : null}
            </div>
            <Button
              variant="primary"
              size="md"
              disabled={previewAccessBusy}
              onClick={onOpenPreview}
              className="[@media(pointer:coarse)]:min-h-[44px]"
            >
              {previewAccessBusy ? <Loader2 size={14} className="animate-spin" /> : <ExternalLink size={14} />}
              Mở preview
            </Button>
          </div>

          {previewAccessError ? (
            <p className="rounded border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-xs text-danger">
              {previewAccessError}
            </p>
          ) : null}

          {previewAccess ? (
            <div className="space-y-2 border-t border-line pt-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <a
                  href={previewAccess.previewUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-[var(--control-h)] items-center gap-1.5 rounded-md border border-accent/40 bg-accent/12 px-3 text-xs font-medium text-accent transition-colors hover:bg-accent/20 [@media(pointer:coarse)]:min-h-[44px]"
                >
                  <ExternalLink size={13} /> Mở tab preview
                </a>
                <span className="text-xs text-ink-faint">
                  Basic auth không gắn vào URL
                </span>
              </div>

              <CopyRow
                label="Tài khoản"
                value={previewAccess.username}
                mono
                onCopy={() => onCopy('tài khoản preview', previewAccess.username)}
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="shrink-0 text-xs uppercase tracking-wider text-ink-faint">Mật khẩu</span>
                <span className="min-w-0 flex-1 truncate text-right font-mono text-xs text-ink-dim">
                  {showPassword ? previewAccess.password : '••••••••••••'}
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={onToggleShowPassword}
                    className="[@media(pointer:coarse)]:min-h-[44px]"
                  >
                    {showPassword ? <EyeOff size={12} /> : <Eye size={12} />}
                    {showPassword ? 'Ẩn' : 'Hiện'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onCopy('mật khẩu preview', previewAccess.password)}
                    className="[@media(pointer:coarse)]:min-h-[44px]"
                  >
                    <Copy size={12} /> Chép
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-ink-faint">Chưa có URL preview đang hoạt động.</p>
      )}

      {preview ? (
        <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
          <div className="rounded border border-line bg-panel px-2 py-1.5">
            <span className="text-ink-faint">Lint</span>
            <div className="font-mono text-ink-dim num">{preview.counters?.lint ?? 0}/5</div>
          </div>
          <div className="rounded border border-line bg-panel px-2 py-1.5">
            <span className="text-ink-faint">AI test</span>
            <div className="font-mono text-ink-dim num">{preview.counters?.test ?? 0}/3</div>
          </div>
          <div className="rounded border border-line bg-panel px-2 py-1.5">
            <span className="text-ink-faint">Review</span>
            <div className="font-mono text-ink-dim num">{preview.counters?.review ?? 0}/4</div>
          </div>
          <div className="rounded border border-line bg-panel px-2 py-1.5">
            <span className="text-ink-faint">CI</span>
            <div className="font-mono text-ink-dim num">{preview.counters?.ci ?? 0}/4</div>
          </div>
        </div>
      ) : null}

      {preview?.imageDigest || preview?.headSha ? (
        <div className="space-y-1 text-xs text-ink-faint">
          {preview.headSha ? (
            <div className="truncate font-mono" title={preview.headSha}>
              sha: {preview.headSha.slice(0, 12)}
            </div>
          ) : null}
          {preview.imageDigest ? (
            <div className="truncate font-mono" title={preview.imageDigest}>
              digest: {preview.imageDigest}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="border-t border-line pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            size="md"
            variant="default"
            onClick={onToggleLog}
            className="[@media(pointer:coarse)]:min-h-[44px]"
          >
            <FileText size={13} />
            {logOpen ? 'Ẩn log build' : 'Xem log build'}
          </Button>

          {logOpen ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {availableRounds.map((r) => (
                <Button
                  key={r}
                  size="sm"
                  variant={(logRound ?? logData?.round) === r ? 'primary' : 'ghost'}
                  onClick={() => onRefreshLog(r)}
                  className="num [@media(pointer:coarse)]:min-h-[44px]"
                >
                  r{r}
                </Button>
              ))}
              <Button
                size="sm"
                variant="ghost"
                disabled={logBusy}
                onClick={() => onRefreshLog(logRound)}
                className="[@media(pointer:coarse)]:min-h-[44px]"
              >
                {logBusy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Tải lại
              </Button>
            </div>
          ) : null}
        </div>

        {logOpen ? (
          <div className="mt-2.5 space-y-2">
            {logData ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge tone="neutral" className="num">Vòng {logData.round}</Badge>
                {logData.truncated ? (
                  <Badge tone="attention">Đã cắt bớt (2 MB cuối)</Badge>
                ) : null}
              </div>
            ) : null}
            {logBusy && !logData ? (
              <p className="flex items-center gap-1.5 text-xs text-ink-dim">
                <Loader2 size={13} className="animate-spin" /> Đang tải log build…
              </p>
            ) : null}
            {logError ? (
              <p className="rounded border border-danger/40 bg-danger/10 px-2.5 py-2 text-xs text-danger">
                {logError}
              </p>
            ) : null}
            {logData ? (
              <pre className="max-h-72 overflow-auto rounded-md border border-line bg-canvas p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-ink-dim">
                {logData.log || 'Chưa có nội dung log.'}
              </pre>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
