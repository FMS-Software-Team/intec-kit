import { AlertTriangle, ArrowDown, ArrowRight, ArrowUp, Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { copyText, relative } from '../lib/format';
import { reviewLabelOf, runDuration, shortModel } from '../lib/dashboard';
import type { SortDir, TodoSort } from '../lib/url-state';
import { TONE_CLASS, isRunning, statusOf } from '../lib/status';
import type { TodoView } from '../lib/types';
import { cn } from '../lib/cn';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { useToast } from './ui/toast';

interface TodoTableProps {
  rows: TodoView[];
  onOpen: (todo: TodoView) => void;
  emptyAlias?: string;
  sort?: TodoSort;
  dir?: SortDir;
  onSortChange?: (sort: TodoSort, dir: SortDir) => void;
  selected?: ReadonlySet<number>;
  onToggleSelect?: (id: number) => void;
  onToggleAll?: () => void;
}

/** How a sort header behaves: id/updated newest first, status most urgent first. */
function nextDir(column: TodoSort, active: boolean, dir: SortDir): SortDir {
  if (active) return dir === 'asc' ? 'desc' : 'asc';
  return column === 'status' ? 'asc' : 'desc';
}

function ariaSortOf(active: boolean, dir: SortDir): 'ascending' | 'descending' | 'none' {
  if (!active) return 'none';
  return dir === 'asc' ? 'ascending' : 'descending';
}

function SortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
  if (!active) return <span className="inline-block w-[11px]" />;
  return dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />;
}

/** Dense task table on desktop and stacked card list on mobile. */
export function TodoTable({
  rows, onOpen, emptyAlias, sort, dir = 'desc', onSortChange, selected, onToggleSelect, onToggleAll,
}: TodoTableProps) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const selectable = Boolean(onToggleSelect && selected);
  const allSelected = selectable && rows.length > 0 && rows.every((todo) => selected?.has(todo.id));

  if (rows.length === 0) {
    const command = `/advise-dispatch --project ${emptyAlias ?? '<alias>'}`;
    return (
      <div className="rounded-lg border border-dashed border-line bg-panel/60 px-4 py-8 text-center">
        <p className="text-[13px] font-medium text-ink">Chưa có todo nào ở đây.</p>
        <p className="mt-1 text-xs text-ink-faint">
          Tạo việc bằng lệnh dưới đây trong pi; dashboard dùng để theo dõi, duyệt, huỷ và retry.
        </p>
        <div className="mx-auto mt-3 flex max-w-md items-center gap-2 rounded-md border border-line bg-sunken px-3 py-1.5">
          <code className="min-w-0 flex-1 truncate text-left font-mono text-xs text-accent">{command}</code>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyText(command)
                .then(() => {
                  setCopied(true);
                  toast.push('Đã chép lệnh /advise-dispatch', 'info');
                  setTimeout(() => setCopied(false), 1500);
                })
                .catch((err) => toast.push(err instanceof Error ? err.message : 'Không chép được', 'error'));
            }}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? 'Đã chép' : 'Chép'}
          </Button>
        </div>
      </div>
    );
  }

  const header = (column: TodoSort, label: string, className: string) => {
    const active = sort === column;
    const ariaSort = ariaSortOf(active, dir);
    if (!onSortChange) {
      return <th className={cn(STICKY_HEAD, className)}>{label}</th>;
    }
    return (
      <th aria-sort={ariaSort} className={cn(STICKY_HEAD, className)}>
        <button
          type="button"
          onClick={() => onSortChange(column, nextDir(column, active, dir))}
          title={`Sắp xếp theo ${label.toLowerCase()}`}
          className={cn(
            'inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 font-medium uppercase tracking-wider transition-colors hover:text-ink',
            active ? 'text-ink' : 'text-ink-faint',
          )}
        >
          {label}
          <SortIcon active={active} dir={dir} />
        </button>
      </th>
    );
  };

  return (
    <>
      <div className="hidden max-h-[calc(100dvh-15rem)] overflow-auto rounded-lg border border-line bg-panel md:block">
        <table className="w-full table-fixed border-collapse text-[13px]">
          <thead>
            <tr className="bg-panel-2/80 text-left text-xs font-medium uppercase tracking-wider text-ink-faint">
              {selectable ? (
                <th className={cn(STICKY_HEAD, 'w-9 px-2 py-2.5')}>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={() => onToggleAll?.()}
                    aria-label={allSelected ? 'Bỏ chọn tất cả todo' : 'Chọn tất cả todo trong bảng'}
                    className="size-3.5 cursor-pointer accent-[var(--color-accent)]"
                  />
                </th>
              ) : null}
              {header('id', '#', 'w-14 px-3 py-2.5')}
              <th className={cn(STICKY_HEAD, 'w-28 px-3 py-2.5')}>Dự án</th>
              <th className={cn(STICKY_HEAD, 'px-3 py-2.5')}>Tiêu đề</th>
              <th className={cn(STICKY_HEAD, 'w-32 px-3 py-2.5')}>Model</th>
              <th className={cn(STICKY_HEAD, 'w-24 px-3 py-2.5')}>Review</th>
              <th className={cn(STICKY_HEAD, 'w-24 px-3 py-2.5')}>Chạy</th>
              {header('status', 'Trạng thái', 'w-44 px-3 py-2.5')}
              {header('updated', 'Cập nhật', 'w-28 px-3 py-2.5 text-right')}
              <th className={cn(STICKY_HEAD, 'w-8 px-2 py-2.5')} />
            </tr>
          </thead>
          <tbody>
            {rows.map((todo) => {
              const status = statusOf(todo);
              const lastActivity = todo.run?.lastActivity;
              const duration = runDuration(todo.run);
              const review = reviewLabelOf(todo);
              return (
                // biome-ignore lint/a11y/useSemanticElements: a table row cannot be a <button>; the row opens the drawer
                <tr
                  key={todo.id}
                  tabIndex={0}
                  role="button"
                  data-todo-row={todo.id}
                  aria-label={`#${todo.id} ${todo.name} — ${status.label}`}
                  className="cursor-pointer border-t border-line transition-colors hover:bg-panel-2/60 focus-visible:bg-panel-2/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/70"
                  onClick={(event) => {
                    event.currentTarget.focus();
                    onOpen(todo);
                  }}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onOpen(todo);
                    }
                  }}
                >
                  {selectable ? (
                    <td className="px-2 py-2.5">
                      <input
                        type="checkbox"
                        checked={selected?.has(todo.id) ?? false}
                        onChange={() => onToggleSelect?.(todo.id)}
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                        aria-label={`Chọn todo #${todo.id}`}
                        className="size-3.5 cursor-pointer accent-[var(--color-accent)]"
                      />
                    </td>
                  ) : null}
                  <td className="px-3 py-2.5 font-mono text-xs text-ink-faint num">
                    <button
                      type="button"
                      title="Bấm để chép id"
                      aria-label={`Chép id todo #${todo.id}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        copyText(String(todo.id))
                          .then(() => toast.push(`Đã chép id #${todo.id}`, 'info'))
                          .catch((e: unknown) =>
                            toast.push(e instanceof Error ? e.message : 'Không chép được', 'error'),
                          );
                      }}
                      onKeyDown={(event) => event.stopPropagation()}
                      className="cursor-copy rounded px-0.5 hover:bg-panel-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
                    >
                      #{todo.id}
                    </button>
                  </td>
                  <td className="truncate px-3 py-2.5 text-xs text-ink-dim" title={todo.projects.join(', ')}>
                    {todo.projects.join(', ')}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="truncate font-medium text-ink" title={todo.name}>
                      {todo.name}
                    </div>
                    {todo.branch ? <div className="truncate font-mono text-xs text-ink-faint">{todo.branch}</div> : null}
                  </td>
                  <td className="px-3 py-2.5 font-mono text-[11px] text-ink-dim">
                    <ModelCell todo={todo} />
                  </td>
                  <td className="px-3 py-2.5">
                    {review ? (
                      <Badge tone={review.tone} title={review.title}>
                        {review.label}
                      </Badge>
                    ) : (
                      <span className="text-xs text-ink-faint">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-xs text-ink-dim num" title={lastActivity?.at ?? ''}>
                    {duration ?? <span className="text-ink-faint">—</span>}
                  </td>
                  <td className="px-3 py-2.5">
                    <span className={cn('inline-flex max-w-full items-center gap-1.5 text-xs', TONE_CLASS[status.tone])}>
                      <status.Icon
                        size={13}
                        className={cn('shrink-0', isRunning(todo) && status.key === 'working' ? 'animate-spin' : '')}
                      />
                      <span className="truncate font-medium">{status.label}</span>
                      {status.hint ? <span className="truncate text-xs text-ink-faint">· {status.hint}</span> : null}
                    </span>
                  </td>
                  <td className="px-3 py-2.5 text-right text-xs text-ink-faint num" title={lastActivity?.label ?? ''}>
                    {lastActivity ? relative(lastActivity.at) : relative(todo.createdAt)}
                  </td>
                  <td className="px-2 py-2.5 text-right text-ink-faint">
                    <ArrowRight size={13} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="space-y-2.5 md:hidden">
        {rows.map((todo) => {
          const status = statusOf(todo);
          const lastActivity = todo.run?.lastActivity;
          const duration = runDuration(todo.run);
          const review = reviewLabelOf(todo);
          return (
            <button
              key={todo.id}
              type="button"
              data-todo-row={todo.id}
              onClick={() => onOpen(todo)}
              aria-label={`#${todo.id} ${todo.name} — ${status.label}`}
              className="w-full cursor-pointer rounded-lg border border-line bg-panel p-3 text-left transition-colors hover:border-line-strong hover:bg-panel-2/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs text-ink-faint num">
                  #{todo.id} · {todo.projects.join(', ')}
                </span>
                <span className={cn('inline-flex items-center gap-1 text-xs font-medium', TONE_CLASS[status.tone])}>
                  <status.Icon
                    size={13}
                    className={isRunning(todo) && status.key === 'working' ? 'animate-spin' : ''}
                  />
                  {status.label}
                </span>
              </div>
              <div className="mt-1.5 truncate text-[13px] font-semibold text-ink">{todo.name}</div>
              {todo.branch ? <div className="truncate font-mono text-xs text-ink-faint">{todo.branch}</div> : null}
              <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-line pt-2 text-xs">
                <span className="min-w-0 truncate font-mono text-ink-dim">
                  <ModelCell todo={todo} compact />
                </span>
                <span className="flex shrink-0 items-center gap-2 text-ink-faint num">
                  {review ? <Badge tone={review.tone}>{review.label}</Badge> : null}
                  <span>{duration ?? '—'}</span>
                  <span>{lastActivity ? relative(lastActivity.at) : relative(todo.createdAt)}</span>
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </>
  );
}

const STICKY_HEAD = 'sticky top-0 z-10 bg-panel-2';

/**
 * Surfaces configured vs actual model clearly and flags unconfigured or drifted runs.
 * The provider prefix is dropped from the dense column; the full ref stays in `title`.
 */
function ModelCell({ todo, compact = false }: { todo: TodoView; compact?: boolean }) {
  // A fresh todo has no model snapshot any more; the resolved runner is what will actually run.
  const configured = todo.run?.configuredModel ?? todo.runner?.model ?? todo.model;
  const actual = todo.run?.model ?? null;
  if (!configured && !actual) {
    return (
      <Badge tone="danger">
        <AlertTriangle size={11} /> Chưa cấu hình
      </Badge>
    );
  }
  if (!configured) {
    return (
      <span className="block truncate" title={actual ?? undefined}>
        {shortModel(actual)}
      </span>
    );
  }
  if (!actual || actual === configured) {
    return (
      <span className="block truncate text-ink-dim" title={configured}>
        {shortModel(configured)}
      </span>
    );
  }
  if (compact) {
    return (
      <span className="truncate text-attention" title={`đặt: ${configured} | chạy: ${actual}`}>
        {shortModel(actual)} (đặt {shortModel(configured)})
      </span>
    );
  }
  return (
    <span className="block min-w-0">
      <span className="block truncate text-attention" title={`đặt: ${configured}\nchạy: ${actual}`}>
        {shortModel(actual)}
      </span>
      <span className="block truncate text-ink-faint" title="model đặt trong todo">
        đặt: {shortModel(configured)}
      </span>
    </span>
  );
}
