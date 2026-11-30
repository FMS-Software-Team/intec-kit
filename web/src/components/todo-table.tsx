import { ArrowRight, Copy, Plus } from 'lucide-react';
import { useState } from 'react';
import { copyText, relative } from '../lib/format';
import { TONE_CLASS, isRunning, statusOf } from '../lib/status';
import type { TodoView } from '../lib/types';
import { cn } from '../lib/cn';
import { Button } from './ui/button';

interface TodoTableProps {
  rows: TodoView[];
  onOpen: (todo: TodoView) => void;
  emptyAlias?: string;
}

/** Dense one-line-per-task table: id · project · title · model · status · last activity. */
export function TodoTable({ rows, onOpen, emptyAlias }: TodoTableProps) {
  const [copied, setCopied] = useState(false);
  if (rows.length === 0) {
    const command = `/advise-dispatch --project ${emptyAlias ?? '<alias>'}`;
    return (
      <div className="rounded-md border border-dashed border-line px-4 py-8 text-center">
        <p className="text-[13px] text-ink-dim">Chưa có todo nào ở đây.</p>
        <p className="mt-1 text-xs text-ink-faint">Tạo việc bằng lệnh dưới đây trong pi; web chỉ duyệt, huỷ và retry.</p>
        <div className="mx-auto mt-3 flex max-w-md items-center gap-2 rounded border border-line bg-canvas px-2 py-1.5">
          <code className="min-w-0 flex-1 truncate text-left font-mono text-xs text-accent">{command}</code>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyText(command).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            <Copy size={12} /> {copied ? 'Đã chép' : 'Chép'}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-md border border-line">
      <table className="w-full table-fixed border-collapse text-[13px]">
        <thead>
          <tr className="bg-panel-2 text-left text-[11px] uppercase tracking-wide text-ink-faint">
            <th className="w-14 px-2 py-1.5 font-medium">#</th>
            <th className="w-32 px-2 py-1.5 font-medium">Dự án</th>
            <th className="px-2 py-1.5 font-medium">Tiêu đề</th>
            <th className="w-56 px-2 py-1.5 font-medium">Model</th>
            <th className="w-52 px-2 py-1.5 font-medium">Trạng thái</th>
            <th className="w-32 px-2 py-1.5 font-medium">Hoạt động cuối</th>
            <th className="w-8 px-1 py-1.5" />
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
                className="cursor-pointer border-t border-line/70 hover:bg-panel-2/60 focus:bg-panel-2/60"
                onClick={() => onOpen(todo)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onOpen(todo);
                  }
                }}
              >
                <td className="px-2 py-1.5 font-mono text-xs text-ink-faint">#{todo.id}</td>
                <td className="truncate px-2 py-1.5 text-xs text-ink-dim" title={todo.projects.join(', ')}>
                  {todo.projects.join(', ')}
                </td>
                <td className="px-2 py-1.5">
                  <div className="truncate text-ink" title={todo.name}>
                    {todo.name}
                  </div>
                  {todo.branch ? <div className="truncate font-mono text-[11px] text-ink-faint">{todo.branch}</div> : null}
                </td>
                <td className="px-2 py-1.5 font-mono text-[11px] text-ink-dim">
                  <ModelCell todo={todo} />
                </td>
                <td className="px-2 py-1.5">
                  <span className={cn('inline-flex items-center gap-1.5 text-xs', TONE_CLASS[status.tone])}>
                    <status.Icon size={13} className={isRunning(todo) && status.key === 'working' ? 'animate-spin' : ''} />
                    <span className="font-medium">{status.label}</span>
                    {status.hint ? <span className="truncate text-[11px] text-ink-faint">· {status.hint}</span> : null}
                  </span>
                </td>
                <td className="px-2 py-1.5 text-xs text-ink-faint" title={lastActivity?.label ?? ''}>
                  {lastActivity ? relative(lastActivity.at) : relative(todo.createdAt)}
                </td>
                <td className="px-1 py-1.5 text-ink-faint">
                  <ArrowRight size={13} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The agent can end up on another model than the todo asked for (pi re-applies its own
 * defaults at startup), so show the real one and flag the drift instead of hiding it.
 */
function ModelCell({ todo }: { todo: TodoView }) {
  const configured = todo.model;
  const actual = todo.run?.model ?? null;
  if (!configured && !actual) return <span title="">—</span>;
  if (!configured) return <span className="truncate">{actual}</span>;
  if (!actual || actual === configured) {
    return (
      <span className="truncate" title={configured}>
        {configured}
      </span>
    );
  }
  return (
    <span className="block min-w-0">
      <span className="block truncate text-attention" title={`đặt: ${configured}\nchạy: ${actual}`}>
        {actual}
      </span>
      <span className="block truncate text-ink-faint" title="model đặt trong todo">
        ↳ đặt {configured}
      </span>
    </span>
  );
}

export function AddTodoHint({ alias }: { alias?: string }) {
  return (
    <div className="flex items-center gap-2 text-xs text-ink-faint">
      <Plus size={12} /> Tạo todo bằng <code className="font-mono">/advise-dispatch --project {alias ?? '<alias>'}</code>
    </div>
  );
}