import fs from "node:fs";
import path from "node:path";
import type { ProjectRegistry } from "../projects.js";
import { CI_MAX_FIX_ROUNDS, NOTIFY_DEFAULT_MAX_ATTEMPTS, type TodoItem, type TodoQueue } from "./types.js";
import { resolveNotifyMaxAttempts, resolveRunner, shorten } from "./store.js";
import { prRef, sha7Of } from "./notify.js";

/** The tree `intec todo show` prints: the todo line, its worktree, model, verify, notify and send. */
export function todoShowLines(
  item: TodoItem,
  queue?: Pick<TodoQueue, 'defaults'>,
  registry?: ProjectRegistry | null,
): string[] {
  const branch = item.branch ? `  branch ${item.branch}` : '';
  const lines = [
    `#${item.id}  ${item.name}  ${item.state}${branch}`,
    `     worktree ${item.worktreePath ?? '-'}`,
  ];
  if (item.orphanWorktrees?.length) lines.push(`     orphan  ${item.orphanWorktrees.join(' ')}`);
  // The model this todo would run with right now, not a snapshot taken when it was queued.
  const worker = resolveRunner(registry, item, queue ?? {});
  const effort = worker.effort ? ` effort ${worker.effort}` : '';
  lines.push(`     model   runner ${worker.model ?? '(chưa cấu hình)'}${effort}`);
  const ran = item.ranSkill && item.ranSkill !== worker.skill ? `  (lần chạy trước: ${item.ranSkill})` : '';
  lines.push(`     skill   ${worker.skill}${ran}`);
  if (item.verify) {
    const slot = item.verifySlot === undefined ? '' : `  slot ${item.verifySlot}`;
    const why = item.verify.reason ? `  — ${shorten(item.verify.reason, 120)}` : '';
    lines.push(`     verify  ${item.verify.state}${slot}${why}`);
    if (item.verify.log) lines.push(`        log ${item.verify.log}`);
    if (item.verifyOut) {
      const verdict = path.join(item.verifyOut, 'verdict.md');
      if (fs.existsSync(verdict)) lines.push(`        verdict ${verdict}`);
    }
  }
  if (item.notifyThread) lines.push(notifyShowLine(item, queue));
  if (item.pr) {
    const rounds = item.ciFixRounds ? ` · vòng sửa ${item.ciFixRounds}/${CI_MAX_FIX_ROUNDS}` : '';
    const why = item.ci?.reason ? ` — ${shorten(item.ci.reason, 120)}` : '';
    lines.push(`     ci      ${item.ci?.state ?? 'pending'} · ${prRef(item)} · sha ${sha7Of(item)}${rounds}${why}`);
    const jobs = item.ci?.failed.length ? `: ${item.ci.failed.join(', ')}` : '';
    if (jobs) lines.push(`        job lỗi${jobs}`);
    if (item.ciForceReason) lines.push(`        bỏ qua CI: ${shorten(item.ciForceReason, 120)}`);
  }
  if (item.pendingSend) {
    const why = item.pendingSend.reason ? ` — ${shorten(item.pendingSend.reason, 120)}` : '';
    lines.push(`     send    chờ slot từ ${item.pendingSend.at}${why}`);
    lines.push(`        ↳ ${shorten(item.pendingSend.text, 160)}`);
  }
  return lines;
}

/** One line: where the reports go, how many tries failed, and whether the queue gave up. */
function notifyShowLine(item: TodoItem, queue?: Pick<TodoQueue, 'defaults'>): string {
  const attempts = item.notifyAttempts ?? 0;
  const max = queue ? resolveNotifyMaxAttempts(queue) : NOTIFY_DEFAULT_MAX_ATTEMPTS;
  const parts = [`thread ${item.notifyThread}`, `${attempts}/${max} lần thử`];
  if (item.notifyError) parts.push(`lỗi cuối: ${shorten(item.notifyError, 120)}`);
  if (item.notifyGaveUp) parts.push(`đã bỏ báo chat ${item.notifyGaveUp}`);
  return `     notify  ${parts.join(' · ')}`;
}
