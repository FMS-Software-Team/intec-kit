import { Activity, AlertTriangle, HardDrive, RefreshCw, Server } from 'lucide-react';
import { formatBytesMb } from '../lib/kanban';
import {
  containerCpuSummary,
  diskBuildCacheSummary,
  diskFreeSummary,
  diskRootSummary,
  sliceHighSummary,
  sliceMemorySummary,
  slicePercentSummary,
  sliceQuotaSummary,
  sliceStatusTitle,
  sliceUsedPercent,
} from '../lib/capacity-text';
import type { CapacityPayload, CapacityWarnLevel } from '../lib/types';
import { cn } from '../lib/cn';
import { Badge } from './ui/badge';
import { Button } from './ui/button';

interface CapacityPanelProps {
  capacity: CapacityPayload | null;
  onRefresh: () => void;
}

function warnTone(level: CapacityWarnLevel | undefined): 'accent' | 'attention' | 'danger' {
  if (level === 'warn90') return 'danger';
  if (level === 'warn75') return 'attention';
  return 'accent';
}

function barColor(level: CapacityWarnLevel | undefined): string {
  if (level === 'warn90') return 'bg-danger';
  if (level === 'warn75') return 'bg-attention';
  return 'bg-accent';
}

export function CapacityPanel({ capacity, onRefresh }: CapacityPanelProps) {
  if (!capacity) {
    return (
      <section className="rounded-lg border border-dashed border-line bg-panel p-6 text-center text-xs text-ink-dim">
        Đang tải dữ liệu tài nguyên từ /api/capacity...
      </section>
    );
  }

  const slice = capacity.slice;
  const slicePctValue = sliceUsedPercent(slice);
  const slicePct = slicePctValue === null ? null : Number.parseInt(slicePctValue, 10);
  const disk = capacity.disk;
  const containers = capacity.containers ?? [];
  const diskDeltas = Object.entries(disk?.perTodoDelta ?? {});

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight text-ink">
            <Activity size={16} className="text-accent" /> Mức sử dụng hiện tại
          </h2>
          <p className="mt-0.5 text-xs text-ink-dim">
            Theo dõi intec-preview.slice, ổ đĩa Docker, mức tiêu thụ container (cảnh báo tại 75% và 90%) và ngân sách RAM agent.
          </p>
        </div>

        <Button size="sm" variant="default" onClick={onRefresh}>
          <RefreshCw size={13} /> Làm mới
        </Button>
      </div>

      {slice?.status === 'none' ? (
        <div
          className="flex items-start gap-2.5 rounded-lg border border-attention/50 bg-attention/10 px-3.5 py-2.5 text-xs text-attention"
          data-testid="slice-degraded-banner"
        >
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <div>
            <div className="font-medium">Chế độ degraded: chưa có systemd slice intec-preview.slice</div>
            <p className="mt-0.5 text-ink-dim">
              Preview vẫn chạy với --memory từng container, nhưng tổng bộ nhớ toàn slice chưa được systemd cgroup v2 giới hạn cứng ở 10 GB.
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid gap-3 md:grid-cols-2">
        <div className="rounded-lg border border-line bg-panel p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-medium text-ink">
              <Server size={14} className="text-accent" /> {slice?.name ?? 'intec-preview.slice'}
            </span>
            <Badge
              tone={slice?.status === 'active' ? warnTone(slice.warnLevel) : 'attention'}
              title={sliceStatusTitle(slice)}
            >
              {slice?.status === 'active' ? `${slice.warnLevel}` : 'degraded'}
            </Badge>
          </div>

          <div className="flex items-baseline justify-between font-mono text-xs text-ink-dim num">
            <span>
              RAM: {sliceMemorySummary(slice)}
            </span>
            <span>{slicePercentSummary(slice)}</span>
          </div>

          <div className="h-2 w-full overflow-hidden rounded-full bg-sunken">
            <div
              className={cn('h-full transition-all', barColor(slice?.warnLevel))}
              style={{ width: `${slicePct ?? 0}%` }}
            />
          </div>

          <div className="flex flex-wrap gap-3 font-mono text-xs text-ink-faint num">
            <span>High: {sliceHighSummary(slice)}</span>
            <span>CPUQuota: {sliceQuotaSummary(slice)}</span>
            <span>Host RAM trống: {capacity.host.availableMb}/{capacity.host.totalMb} MB</span>
          </div>
        </div>

        <div className="rounded-lg border border-line bg-panel p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-medium text-ink">
              <HardDrive size={14} className="text-accent" /> Ổ đĩa Docker
            </span>
            <Badge
              tone={
                disk?.freeGb !== null && disk?.freeGb !== undefined && disk.freeGb < disk.floorGb
                  ? 'danger'
                  : 'accent'
              }
            >
              Sàn tối thiểu {disk?.floorGb ?? 25} GB
            </Badge>
          </div>

          <div className="grid grid-cols-2 gap-2 font-mono text-xs text-ink-dim num">
            <div>
              <span className="text-ink-faint">Trống:</span>{' '}
              <span className="text-ink">{diskFreeSummary(disk)}</span>
            </div>
            <div>
              <span className="text-ink-faint">Build cache:</span>{' '}
              <span className="text-ink">{diskBuildCacheSummary(disk)}</span>
            </div>
          </div>

          <div className="truncate font-mono text-xs text-ink-faint" title={disk?.dockerRootDir ?? undefined}>
            DockerRootDir: {diskRootSummary(disk)}
          </div>

          {diskDeltas.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 font-mono text-xs text-ink-dim num">
              {diskDeltas.map(([todoId, bytes]) => (
                <span key={todoId} className="rounded bg-sunken px-1.5 py-0.5">
                  #{todoId}: {formatBytesMb(bytes)}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className="rounded-lg border border-line bg-panel p-3.5 space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-ink">Container Preview đang theo dõi</h2>
          <span className="font-mono text-xs text-ink-faint num">{containers.length} container</span>
        </div>

        {containers.length === 0 ? (
          <p className="text-xs text-ink-faint">Chưa có container preview nào hoạt động.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-line text-xs text-ink-faint">
                  <th className="py-2 pr-3 font-medium">Todo</th>
                  <th className="py-2 pr-3 font-medium">Container</th>
                  <th className="py-2 pr-3 font-medium">Mức cảnh báo</th>
                  <th className="py-2 pr-3 font-medium">CPU live / 10m max</th>
                  <th className="py-2 pr-3 font-medium">RAM live / limit / 10m max</th>
                  <th className="py-2 font-medium">Disk delta</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line font-mono text-xs num">
                {containers.map((c) => (
                  <tr key={`${c.todoId}-${c.containerName}`}>
                    <td className="py-2 pr-3 text-ink">#{c.todoId}</td>
                    <td className="py-2 pr-3 text-ink-dim">{c.containerName}</td>
                    <td className="py-2 pr-3">
                      <Badge tone={warnTone(c.warnLevel)}>{c.warnLevel}</Badge>
                    </td>
                    <td className="py-2 pr-3 text-ink-dim">
                      {containerCpuSummary(c.latest, c.max10m)}
                    </td>
                    <td className="py-2 pr-3 text-ink-dim">
                      {c.latest
                        ? `${formatBytesMb(c.latest.memoryBytes)} / ${formatBytesMb(c.latest.memoryLimitBytes)}`
                        : 'n/a (đã dừng)'}
                      {c.max10m ? ` · max ${formatBytesMb(c.max10m.memoryBytes)}` : ''}
                    </td>
                    <td className="py-2 text-ink-dim">
                      {c.latest ? formatBytesMb(c.latest.diskDeltaBytes) : 'n/a'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-lg border border-line bg-panel p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-semibold text-ink">Ngân sách RAM Agent</h2>
          <span className="font-mono text-xs text-ink-faint num">
            Budget: {capacity.budget.agentMemoryBudgetMb} MB · Dự phòng OS: {capacity.budget.reservedMb} MB
          </span>
        </div>

        {capacity.agents.length === 0 ? (
          <p className="text-xs text-ink-faint">Không có agent todo nào đang chạy.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-line text-xs text-ink-faint">
                  <th className="py-2 pr-3 font-medium">Todo</th>
                  <th className="py-2 pr-3 font-medium">Agent / Model</th>
                  <th className="py-2 pr-3 font-medium">Trạng thái</th>
                  <th className="py-2 font-medium">RSS / Estimate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line font-mono text-xs num">
                {capacity.agents.map((a) => (
                  <tr key={`${a.todoId}-${a.agent}`}>
                    <td className="py-2 pr-3 text-ink">#{a.todoId}</td>
                    <td className="py-2 pr-3 text-ink-dim">
                      {a.agent}{a.model ? ` · ${a.model}` : ''}
                    </td>
                    <td className="py-2 pr-3">
                      <Badge tone={a.state === 'running' ? 'progress' : 'neutral'}>{a.state}</Badge>
                    </td>
                    <td className="py-2 text-ink-dim">
                      {a.rssMb} MB / {a.estimateMb} MB ({a.source})
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
