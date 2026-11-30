import { ArrowRight, Check, Copy, AlertTriangle } from 'lucide-react';
import { useState } from 'react';
import { copyText, relative } from '../lib/format';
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
}

/** Dense task table on desktop and stacked card list on mobile. */
export function TodoTable({ rows, onOpen, emptyAlias }: TodoTableProps) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);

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

  return (
    <>
      <div className="hidden overflow-x-auto rounded-lg border border-line bg-panel md:block">
        <table className="w-full table-fixed border-collapse text-[13px]">
          <thead>
            <tr className="bg-panel-2/80 text-left text-[11px] font-medium uppercase tracking-wider text-ink-faint">
              <th className="w-16 px-3 py-2.5">#</th>
              <th className="w-32 px-3 py-2.5">Dự án</th>
              <th className="px-3 py-2.5">Tiêu đề</th>
              <th className="w-56 px-3 py-2.5">Model</th>
              <th className="w-48 px-3 py-2.5">Trạng thái</th>
              <th className="w-32 px-3 py-2.5 text-right">Cập nhật</th>
              <th className="w-9 px-2 py-2.5" />
            </tr>
          </thead>
          <tbody>
            {rows.map((todo) => {
              const status = statusOf(todo);
              const lastActivity = todo.run?.lastActivity;
              return (
                <tr
                  key={todo.id}
                  tabIndex={0}
                  className="cursor-pointer border-t border-line transition-colors hover:bg-panel-2/60 focus-visible:bg-panel-2/60 focus-visible:outline-none"
                  onClick={() => onOpen(todo)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onOpen(todo);
                    }
                  }}
                >
                  <td className="px-3 py-2.5 font-mono text-xs text-ink-faint num">#{todo.id}</td>
                  <td className="truncate px-3 py-2.5 text-xs text-ink-dim" title={todo.projects.join(', ')}>
                    {todo.projects.join(', ')}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="truncate font-medium text-ink" title={todo.name}>
                      {todo.name}
                    </div>
                    {todo.branch ? <div className="truncate font-mono text-[11px] text-ink-faint">{todo.branch}</div> : null}
                  </td>
                  <td className="px-3 py-2.5 font-mono text-[11px] text-ink-dim">
                    <ModelCell todo={todo} />
                  </td>
                  <td className="px-3 py-2.5">
                    <span className={cn('inline-flex max-w-full items-center gap-1.5 text-xs', TONE_CLASS[status.tone])}>
                      <status.Icon
                        size={13}
                        className={cn('shrink-0', isRunning(todo) && status.key === 'working' ? 'animate-spin' : '')}
                      />
                      <span className="truncate font-medium">{status.label}</span>
                      {status.hint ? <span className="truncate text-[11px] text-ink-faint">· {status.hint}</span> : null}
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
          return (
            <button
              key={todo.id}
              type="button"
              onClick={() => onOpen(todo)}
              className="w-full cursor-pointer rounded-lg border border-line bg-panel p-3 text-left transition-colors hover:border-line-strong hover:bg-panel-2/50"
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
              {todo.branch ? <div className="truncate font-mono text-[11px] text-ink-faint">{todo.branch}</div> : null}
              <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-line pt-2 text-[11px]">
                <span className="min-w-0 truncate font-mono text-ink-dim">
                  <ModelCell todo={todo} compact />
                </span>
                <span className="shrink-0 text-ink-faint num">
                  {lastActivity ? relative(lastActivity.at) : relative(todo.createdAt)}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </>
  );
}

/**
 * Surfaces configured vs actual model clearly and flags unconfigured or drifted runs.
 */
function ModelCell({ todo, compact = false }: { todo: TodoView; compact?: boolean }) {
  const configured = todo.run?.configuredModel ?? todo.model;
  const actual = todo.run?.model ?? null;
  if (!configured && !actual) {
    return (
      <Badge tone="danger" className="text-[10px]">
        <AlertTriangle size={11} /> Chưa cấu hình
      </Badge>
    );
  }
  if (!configured) {
    return (
      <span className="block truncate" title={actual ?? undefined}>
        {actual}
      </span>
    );
  }
  if (!actual || actual === configured) {
    return (
      <span className="block truncate text-ink-dim" title={configured}>
        {configured}
      </span>
    );
  }
  if (compact) {
    return (
      <span className="truncate text-attention" title={`đặt: ${configured} | chạy: ${actual}`}>
        {actual} (đặt {configured})
      </span>
    );
  }
  return (
    <span className="block min-w-0">
      <span className="block truncate text-attention" title={`đặt: ${configured}\nchạy: ${actual}`}>
        {actual}
      </span>
      <span className="block truncate text-ink-faint" title="model đặt trong todo">
        đặt: {configured}
      </span>
    </span>
  );
}
