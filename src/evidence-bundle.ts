import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TodoItemWithPreview } from './preview-lifecycle.js';
import { parseVerdict, VERDICT_FILE, type TestVerdict } from './preview-verify-spec.js';
import { summarizeReviewForBundle, type ReviewBundleSummary } from './todos/review-mail.js';
import { reviewEnabled } from './todos/store.js';
import type { TodoItem, TodoQueue } from './todos/types.js';

export const EVIDENCE_BUNDLE_CHANGED_FILES_LIMIT = 100;

export interface EvidenceAcSummary {
  id: string;
  type?: string;
  result: string;
  evidence: string;
}

export interface EvidenceBundle {
  schemaVersion: '1';
  todoId: number;
  project: string;
  branch: string | null;
  generatedAt: string;
  previewUrl: string | null;
  imageDigest: string | null;
  contextDigest: string | null;
  verifyOutcome: {
    l1State: string | null;
    verdictOverall: TestVerdict | null;
    round: number | null;
    maxRounds: number | null;
    acSummary: EvidenceAcSummary[];
  };
  reviewSummary: ReviewBundleSummary;
  changedFiles: string[];
  totalChangedFiles: number;
}

function stripUrlCreds(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return raw.replace(/(https?:\/\/)[^:@/\s]+:[^@/\s]+@/gi, '$1');
  }
}

export function evidenceBundleDir(home: string): string {
  return path.join(home, '.config', 'intec', 'evidence');
}

export function evidenceBundlePath(home: string, todoId: number): string {
  return path.join(evidenceBundleDir(home), `${todoId}.json`);
}

export function evidenceBundleReportPath(worktreePath: string, todoId: number): string {
  return path.join(worktreePath, 'plans', 'reports', `evidence-bundle-${todoId}.md`);
}

function listChangedFiles(item: TodoItemWithPreview): string[] {
  if (!item.worktreePath || !fs.existsSync(item.worktreePath)) return [];
  const baseSha = item.preview?.baseSha;
  const runGit = (args: string[]): string[] => {
    const out = execFileSync('git', args, {
      cwd: item.worktreePath as string,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  };
  try {
    if (baseSha) return runGit(['diff', '--name-only', `${baseSha}...HEAD`]);
  } catch {
    // Fallback to HEAD diff-tree below.
  }
  try {
    return runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']);
  } catch {
    return [];
  }
}

export function buildEvidenceBundle(opts: {
  home?: string;
  item: TodoItemWithPreview;
  queue?: TodoQueue;
  reviewSummary?: ReviewBundleSummary;
  gitDiffFiles?: readonly string[];
  now?: number;
}): EvidenceBundle {
  const { item } = opts;
  const now = opts.now ?? Date.now();
  const revEnabled = opts.queue ? reviewEnabled(item, opts.queue) : Boolean(item.review || item.reviewConfig?.enabled);
  const reviewSummary = opts.reviewSummary ?? summarizeReviewForBundle(item.review, revEnabled);

  let verdictOverall: TestVerdict | null = item.preview?.lastTest?.verdict ?? null;
  let acSummary: EvidenceAcSummary[] = [];
  if (item.worktreePath) {
    const verdictPath = path.join(item.worktreePath, 'plans', 'reports', VERDICT_FILE);
    if (fs.existsSync(verdictPath)) {
      try {
        const parsed = parseVerdict(fs.readFileSync(verdictPath, 'utf-8'));
        verdictOverall = parsed.overall;
        acSummary = parsed.rows.map((row) => ({
          id: row.id,
          result: row.result,
          evidence: row.evidence,
        }));
      } catch {
        // Ignore malformed verdict markdown and keep fallback values.
      }
    }
  }

  const allFiles = opts.gitDiffFiles ? [...opts.gitDiffFiles] : listChangedFiles(item);
  const changedFiles = allFiles.slice(0, EVIDENCE_BUNDLE_CHANGED_FILES_LIMIT);
  const rawPreviewUrl = item.preview?.previewUrl ?? (item as { previewUrl?: string | null }).previewUrl ?? null;

  return {
    schemaVersion: '1',
    todoId: item.id,
    project: item.projects[0] ?? '',
    branch: item.branch ?? null,
    generatedAt: new Date(now).toISOString(),
    previewUrl: stripUrlCreds(rawPreviewUrl),
    imageDigest: item.preview?.imageDigest ?? null,
    contextDigest: item.preview?.contextDigest ?? null,
    verifyOutcome: {
      l1State: item.verify?.state ?? null,
      verdictOverall,
      round: item.preview?.round ?? null,
      maxRounds: item.preview?.maxRounds ?? null,
      acSummary,
    },
    reviewSummary,
    changedFiles,
    totalChangedFiles: allFiles.length,
  };
}

export function saveEvidenceBundle(
  home: string,
  bundle: EvidenceBundle,
  worktreePath?: string | null,
): string {
  const dir = evidenceBundleDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = evidenceBundlePath(home, bundle.todoId);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(bundle, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
  fs.chmodSync(target, 0o600);

  if (worktreePath && fs.existsSync(worktreePath)) {
    try {
      const reportFile = evidenceBundleReportPath(worktreePath, bundle.todoId);
      fs.mkdirSync(path.dirname(reportFile), { recursive: true });
      fs.writeFileSync(reportFile, renderEvidenceBundleMarkdown(bundle), 'utf-8');
    } catch {
      // Worktree report mirror is best-effort; ~/.config/intec/evidence/<id>.json is canonical.
    }
  }
  return target;
}

export function loadEvidenceBundle(home: string, todoId: number): EvidenceBundle | null {
  const file = evidenceBundlePath(home, todoId);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<EvidenceBundle>;
    if (parsed.schemaVersion !== '1' || parsed.todoId !== todoId) return null;
    return {
      ...parsed,
      previewUrl: stripUrlCreds(parsed.previewUrl),
    } as EvidenceBundle;
  } catch {
    return null;
  }
}

export function renderEvidenceBundleMarkdown(bundle: EvidenceBundle): string {
  const safePreview = stripUrlCreds(bundle.previewUrl);
  const v = bundle.verifyOutcome;
  const r = bundle.reviewSummary;
  const lines = [
    `## Evidence Bundle (#${bundle.todoId})`,
    '',
    `- Dự án: ${bundle.project || '-'}`,
    `- Nhánh: ${bundle.branch ?? '-'}`,
    `- Tạo lúc: ${bundle.generatedAt}`,
    `- Preview URL: ${safePreview ?? '-'}`,
    `- Image digest: ${bundle.imageDigest ?? '-'}`,
    `- Context digest: ${bundle.contextDigest ?? '-'}`,
    `- Verify L1: ${v.l1State ?? '-'}`,
    `- AI Verdict: ${v.verdictOverall ?? '-'}${v.round !== null ? ` (vòng ${v.round}${v.maxRounds ? `/${v.maxRounds}` : ''})` : ''}`,
    `- Review: ${r.enabled ? `${r.state} (attempt ${r.attempt}, ${r.rounds} vòng) — ${r.summary}` : 'off'}`,
    `- File thay đổi: ${bundle.totalChangedFiles}${bundle.totalChangedFiles > bundle.changedFiles.length ? ` (hiển thị ${bundle.changedFiles.length} file đầu)` : ''}`,
  ];
  if (v.acSummary.length > 0) {
    lines.push('', '### Kết quả AC', '');
    for (const ac of v.acSummary) {
      lines.push(`- ${ac.id}: ${ac.result}${ac.evidence ? ` — ${ac.evidence}` : ''}`);
    }
  }
  if (bundle.changedFiles.length > 0) {
    lines.push('', '### Danh sách file thay đổi', '');
    for (const file of bundle.changedFiles) {
      lines.push(`- \`${file}\``);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function renderEvidenceBundleNotifyLines(bundle: EvidenceBundle): string[] {
  const safePreview = stripUrlCreds(bundle.previewUrl);
  const hasEvidence = bundle.totalChangedFiles > 0
    || Boolean(safePreview)
    || Boolean(bundle.imageDigest)
    || Boolean(bundle.verifyOutcome.l1State)
    || Boolean(bundle.verifyOutcome.verdictOverall)
    || bundle.reviewSummary.enabled;
  if (!hasEvidence) return [];

  const lines: string[] = [];
  if (bundle.totalChangedFiles > 0) {
    lines.push(`  evidence: changed ${bundle.totalChangedFiles} file(s)`);
  }
  if (safePreview) lines.push(`  preview: ${safePreview}`);
  if (bundle.imageDigest) lines.push(`  digest: ${bundle.imageDigest}`);
  const verifyParts: string[] = [];
  if (bundle.verifyOutcome.l1State) verifyParts.push(`verify=${bundle.verifyOutcome.l1State}`);
  if (bundle.verifyOutcome.verdictOverall) verifyParts.push(`verdict=${bundle.verifyOutcome.verdictOverall}`);
  if (verifyParts.length > 0) lines.push(`  checks: ${verifyParts.join(', ')}`);
  if (bundle.reviewSummary.enabled) {
    lines.push(`  review: ${bundle.reviewSummary.summary}`);
  }
  return lines;
}

export function tryPersistEvidenceBundle(opts: {
  home: string;
  item: TodoItem;
  queue?: TodoQueue;
  reviewSummary?: ReviewBundleSummary;
  gitDiffFiles?: readonly string[];
  now?: number;
}): EvidenceBundle | null {
  try {
    const bundle = buildEvidenceBundle({
      home: opts.home,
      item: opts.item as TodoItemWithPreview,
      queue: opts.queue,
      reviewSummary: opts.reviewSummary,
      gitDiffFiles: opts.gitDiffFiles,
      now: opts.now,
    });
    saveEvidenceBundle(opts.home, bundle, opts.item.worktreePath);
    return bundle;
  } catch {
    return null;
  }
}

export function persistBundlesForCompleted(
  home: string,
  queue: TodoQueue,
  completedIds: readonly number[],
  now?: number,
): void {
  for (const id of completedIds) {
    const item = queue.items.find((entry) => entry.id === id);
    if (!item || item.state !== 'done') continue;
    if (reviewEnabled(item, queue) && item.review?.state !== 'agreed') continue;
    tryPersistEvidenceBundle({ home, item, queue, now });
  }
}
