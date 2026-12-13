import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export type VerifySpecType = 'api' | 'ui';
export type VerifyApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type VerifyApiAuth = 'none' | 'app-login';

const VALID_METHODS: readonly VerifyApiMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export interface VerifySpecApiItem {
  id: string;
  type: 'api';
  method: VerifyApiMethod;
  path: string;
  expectStatus: number;
  jsonPath?: string | string[];
  request?: {
    headers?: Record<string, string>;
    query?: Record<string, string | number | boolean>;
    body?: unknown;
  };
  auth?: VerifyApiAuth;
}

export interface VerifySpecUiItem {
  id: string;
  type: 'ui';
  steps: string[];
  selector?: string;
  expectText?: string;
  screenshot?: boolean;
}

export type VerifySpecItem = VerifySpecApiItem | VerifySpecUiItem;

export type VerifySpecValidationResult =
  | { ok: true; items: VerifySpecItem[] }
  | { ok: false; verdict: 'inconclusive'; blockedReason: 'verify-spec'; reason: string };

const VERIFY_FENCE_RE = /```ya?ml\s+verify\s*\r?\n([\s\S]*?)```/i;

export function parseVerifySpecFromBrief(brief: string): {
  found: boolean;
  rawYaml: string | null;
  parsed: unknown;
  error?: string;
} {
  const match = VERIFY_FENCE_RE.exec(brief);
  if (!match) {
    return { found: false, rawYaml: null, parsed: null };
  }
  const rawYaml = match[1];
  try {
    const parsed: unknown = YAML.parse(rawYaml);
    return { found: true, rawYaml, parsed };
  } catch (e) {
    return {
      found: true,
      rawYaml,
      parsed: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function failSpec(reason: string): VerifySpecValidationResult {
  return {
    ok: false,
    verdict: 'inconclusive',
    blockedReason: 'verify-spec',
    reason,
  };
}

function nonEmptyStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export function validateVerifySpec(brief: string): VerifySpecValidationResult {
  const extracted = parseVerifySpecFromBrief(brief);
  if (!extracted.found) {
    return failSpec('brief thiếu khối ```yaml verify');
  }
  if (extracted.error) {
    return failSpec(`khối yaml verify lỗi cú pháp: ${extracted.error}`);
  }
  if (!extracted.parsed || typeof extracted.parsed !== 'object' || Array.isArray(extracted.parsed)) {
    return failSpec('khối yaml verify phải là object có trường verify: [...]');
  }
  const root = extracted.parsed as Record<string, unknown>;
  if (!Array.isArray(root.verify) || root.verify.length === 0) {
    return failSpec('khối yaml verify phải có mảng verify với ít nhất 1 tiêu chí');
  }

  const seenIds = new Set<string>();
  const items: VerifySpecItem[] = [];

  for (let i = 0; i < root.verify.length; i++) {
    const rawItem = root.verify[i];
    const where = `verify[${i}]`;
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return failSpec(`${where} phải là một object`);
    }
    const o = rawItem as Record<string, unknown>;
    const id = nonEmptyStr(o.id);
    if (!id) {
      return failSpec(`${where} thiếu trường id`);
    }
    if (seenIds.has(id)) {
      return failSpec(`${where} trùng id "${id}"`);
    }
    seenIds.add(id);

    const type = nonEmptyStr(o.type);
    if (type !== 'api' && type !== 'ui') {
      return failSpec(`${where} (${id}): type phải là "api" hoặc "ui" (nhận "${String(o.type ?? '')}")`);
    }

    if (type === 'api') {
      const methodRaw = nonEmptyStr(o.method)?.toUpperCase();
      if (!methodRaw || !VALID_METHODS.includes(methodRaw as VerifyApiMethod)) {
        return failSpec(`${where} (${id}): api.method phải thuộc ${VALID_METHODS.join('|')}`);
      }
      const reqPath = nonEmptyStr(o.path);
      if (!reqPath?.startsWith('/')) {
        return failSpec(`${where} (${id}): api.path phải bắt đầu bằng "/"`);
      }
      if (typeof o.expectStatus !== 'number' || !Number.isInteger(o.expectStatus) || o.expectStatus < 100 || o.expectStatus > 599) {
        return failSpec(`${where} (${id}): api.expectStatus phải là mã HTTP 100..599`);
      }
      let jsonPath: string | string[] | undefined;
      if (o.jsonPath !== undefined && o.jsonPath !== null) {
        if (typeof o.jsonPath === 'string' && o.jsonPath.trim()) {
          jsonPath = o.jsonPath.trim();
        } else if (Array.isArray(o.jsonPath) && o.jsonPath.every((x) => typeof x === 'string' && x.trim())) {
          jsonPath = o.jsonPath.map((x) => (x as string).trim());
        } else {
          return failSpec(`${where} (${id}): api.jsonPath phải là string hoặc mảng string`);
        }
      }
      let auth: VerifyApiAuth | undefined;
      if (o.auth !== undefined && o.auth !== null) {
        if (o.auth !== 'none' && o.auth !== 'app-login') {
          return failSpec(`${where} (${id}): api.auth phải là "none" hoặc "app-login"`);
        }
        auth = o.auth;
      }
      let request: VerifySpecApiItem['request'];
      if (o.request !== undefined && o.request !== null) {
        if (typeof o.request !== 'object' || Array.isArray(o.request)) {
          return failSpec(`${where} (${id}): api.request phải là object`);
        }
        request = o.request as VerifySpecApiItem['request'];
      }
      items.push({
        id,
        type: 'api',
        method: methodRaw as VerifyApiMethod,
        path: reqPath,
        expectStatus: o.expectStatus,
        ...(jsonPath !== undefined ? { jsonPath } : {}),
        ...(request !== undefined ? { request } : {}),
        ...(auth !== undefined ? { auth } : {}),
      });
    } else {
      if (!Array.isArray(o.steps) || o.steps.length === 0) {
        return failSpec(`${where} (${id}): ui.steps phải là mảng không rỗng`);
      }
      const steps: string[] = [];
      for (const s of o.steps) {
        const text = nonEmptyStr(s);
        if (!text) return failSpec(`${where} (${id}): ui.steps chứa phần tử rỗng`);
        steps.push(text);
      }
      const selector = nonEmptyStr(o.selector) ?? undefined;
      const expectText = nonEmptyStr(o.expectText) ?? undefined;
      if (!selector && !expectText) {
        return failSpec(`${where} (${id}): ui phải có selector hoặc expectText`);
      }
      if (o.screenshot !== undefined && typeof o.screenshot !== 'boolean') {
        return failSpec(`${where} (${id}): ui.screenshot phải là boolean`);
      }
      items.push({
        id,
        type: 'ui',
        steps,
        ...(selector ? { selector } : {}),
        ...(expectText ? { expectText } : {}),
        ...(o.screenshot !== undefined ? { screenshot: o.screenshot } : {}),
      });
    }
  }

  return { ok: true, items };
}

// ---------------------------------------------------------------------------
// Verdict parsing & evidence enforcement

export const VERDICT_FILE = 'verdict.md';
export const DATA_PREFIX = (todoId: number, round: number): string => `ik${todoId}r${round}-`;

export const REQUIRED_VERDICT_FIELDS = [
  'todo',
  'project',
  'branch',
  'tested_sha',
  'preview_host',
  'image_digest',
  'context_digest',
  'round',
  'tester_model',
  'test_account',
  'time',
  'be_sha',
  'be_image_digest',
  'schema_fingerprint',
  'base_sha',
  'submodules',
  'tls',
  'lint',
  'env_fingerprint',
  'data_prefix',
  'db_state',
  'not_tested',
  'overall',
] as const;

export type VerdictResult = 'PASS' | 'FAIL' | 'BLOCKED';
export type TestVerdict = 'pass' | 'fail' | 'inconclusive';

export interface VerdictRow {
  id: string;
  result: VerdictResult;
  steps: string;
  evidence: string;
  expected: string;
  actual: string;
}

export interface ParsedVerdict {
  header: Record<string, string>;
  rows: VerdictRow[];
  overall: TestVerdict;
  missing: string[];
}

function splitRow(line: string): string[] {
  return line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

export function parseVerdict(text: string): ParsedVerdict {
  const header: Record<string, string> = {};
  const rows: VerdictRow[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('|')) {
      const cells = splitRow(line);
      if (cells.length < 6) continue;
      const result = cells[1].toUpperCase();
      if (result !== 'PASS' && result !== 'FAIL' && result !== 'BLOCKED') continue;
      if (/^(ac(-?id)?|acceptance)$/i.test(cells[0])) continue;
      rows.push({
        id: cells[0],
        result,
        steps: cells[2],
        evidence: cells[3],
        expected: cells[4],
        actual: cells.slice(5).join(' | '),
      });
      continue;
    }
    const match = /^([a-z][a-z0-9_]*)\s*:\s*(.*)$/i.exec(line);
    if (match) header[match[1].toLowerCase()] = match[2].trim();
  }
  const missing = REQUIRED_VERDICT_FIELDS.filter((field) => !header[field]);
  const overallRaw = (header.overall ?? '').toLowerCase();
  const overall: TestVerdict = overallRaw === 'pass' || overallRaw === 'fail' ? overallRaw : 'inconclusive';
  return { header, rows, overall, missing };
}

export interface EvidenceBaseline {
  beSha?: string | null;
  beImageDigest?: string | null;
  schemaFingerprint?: string | null;
}

export interface EvidenceContext {
  dir: string;
  startMs: number;
  endMs: number;
  expectedSha: string;
  expectedImageDigest?: string;
  expectedContextDigest?: string;
  expectedBaseSha?: string;
  todoId: number;
  round: number;
  sliceStatus?: 'active' | 'none';
  baseline?: EvidenceBaseline;
}

export interface EvidenceOutcome {
  overall: TestVerdict;
  reasons: string[];
  rows: VerdictRow[];
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const SHA256_RE = /(?:sha256[:\s=]+)?[0-9a-f]{64}\b/i;
const HTTP_STATUS_RE = /\b(?:status(?:\s*code)?[:=\s]+|HTTP\/[\d.]+\s+)([1-5]\d{2})\b/i;
const METHOD_REQ_RES_RE = /\b(GET|POST|PUT|PATCH|DELETE|request|response)\b/i;
const DIGEST_HEADER_RE = /x-intec-image-digest\s*[:=]\s*([^\s,;]+)/i;

function checkEvidenceFile(
  ctx: EvidenceContext,
  reference: string,
): { ok: boolean; path?: string; why?: string } {
  const candidate = path.isAbsolute(reference) ? reference : path.join(ctx.dir, reference);
  if (!fs.existsSync(candidate)) {
    return { ok: false, why: `evidence không tồn tại: ${reference}` };
  }
  const stat = fs.statSync(candidate);
  if (!stat.isFile() || stat.size === 0) {
    return { ok: false, why: `evidence rỗng: ${reference}` };
  }
  if (stat.mtimeMs < ctx.startMs - 5_000 || stat.mtimeMs > ctx.endMs + 60_000) {
    return { ok: false, why: `evidence ngoài khoảng thời gian test: ${reference}` };
  }
  return { ok: true, path: candidate };
}

function readEvidenceContent(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}

function isLoginRow(row: VerdictRow): boolean {
  return /login|đăng nhập|sign in/i.test(`${row.id} ${row.steps} ${row.expected}`);
}

function hasDomEvidence(row: VerdictRow, textFilesContent: string): boolean {
  const combined = `${row.steps} ${row.actual} ${textFilesContent}`;
  return /dom|selector|text|element|rendered|heading|badge|button|\[data-|#[a-z0-9_-]+|\.[a-z0-9_-]+/i.test(combined);
}

export function enforceEvidence(
  verdict: ParsedVerdict,
  ctx: EvidenceContext,
  specItems?: readonly VerifySpecItem[],
): EvidenceOutcome {
  const inconclusive: string[] = [];
  const failures: string[] = [];

  if (verdict.missing.length) {
    return {
      overall: 'inconclusive',
      reasons: [`verdict thiếu trường: ${verdict.missing.join(', ')}`],
      rows: verdict.rows,
    };
  }
  if (ctx.sliceStatus === 'none' && !verdict.header.degraded) {
    inconclusive.push('verdict thiếu trường degraded khi slice_status=none');
  }
  if (verdict.header.tested_sha !== ctx.expectedSha) {
    return {
      overall: 'inconclusive',
      reasons: [`verdict test SHA ${verdict.header.tested_sha} ≠ head SHA ${ctx.expectedSha}`],
      rows: verdict.rows,
    };
  }
  if (ctx.expectedImageDigest && verdict.header.image_digest !== ctx.expectedImageDigest) {
    inconclusive.push(`image_digest ${verdict.header.image_digest} ≠ ${ctx.expectedImageDigest}`);
  }
  if (ctx.expectedContextDigest && verdict.header.context_digest !== ctx.expectedContextDigest) {
    inconclusive.push(`context_digest ${verdict.header.context_digest} ≠ ${ctx.expectedContextDigest}`);
  }
  if (ctx.expectedBaseSha && verdict.header.base_sha !== ctx.expectedBaseSha) {
    inconclusive.push(`base_sha ${verdict.header.base_sha} ≠ ${ctx.expectedBaseSha}`);
  }
  if (verdict.header.data_prefix !== DATA_PREFIX(ctx.todoId, ctx.round)) {
    inconclusive.push(`data_prefix ${verdict.header.data_prefix} ≠ ${DATA_PREFIX(ctx.todoId, ctx.round)}`);
  }
  if (verdict.header.tls !== 'caddy-internal' && verdict.header.tls !== 'ignored') {
    inconclusive.push(`tls không hợp lệ: ${verdict.header.tls}`);
  }
  if (verdict.header.lint !== 'pass' && verdict.header.lint !== 'none') {
    inconclusive.push(`lint không hợp lệ: ${verdict.header.lint}`);
  }
  if (verdict.header.db_state !== 'shared') {
    inconclusive.push(`db_state phải là "shared", nhận "${verdict.header.db_state}"`);
  }

  if (ctx.baseline) {
    const schema = verdict.header.schema_fingerprint;
    const beSha = verdict.header.be_sha;
    const beDigest = verdict.header.be_image_digest;
    if (ctx.baseline.schemaFingerprint && schema && schema !== ctx.baseline.schemaFingerprint) {
      inconclusive.push(`schema_fingerprint đổi giữa vòng (${ctx.baseline.schemaFingerprint} → ${schema})`);
    }
    if (ctx.baseline.beSha && beSha && beSha !== 'unknown' && beSha !== ctx.baseline.beSha) {
      inconclusive.push(`backend SHA đổi giữa vòng (${ctx.baseline.beSha.slice(0, 8)} → ${beSha.slice(0, 8)})`);
    }
    if (ctx.baseline.beImageDigest && beDigest && beDigest !== 'unknown' && beDigest !== ctx.baseline.beImageDigest) {
      inconclusive.push(`be_image_digest đổi giữa vòng`);
    }
  }

  if (verdict.rows.length === 0) {
    inconclusive.push('verdict không có dòng AC nào');
  }

  const specById = new Map((specItems ?? []).map((item) => [item.id, item]));
  if (specItems && specItems.length > 0) {
    const rowIds = new Set(verdict.rows.map((r) => r.id));
    for (const item of specItems) {
      if (!rowIds.has(item.id)) {
        inconclusive.push(`thiếu kết quả cho AC ${item.id} trong verdict`);
      }
    }
  }

  const foreignPrefix = new RegExp(`ik${ctx.todoId}r(?!${ctx.round}-)\\d+-`);
  const expectedDigest = ctx.expectedImageDigest ?? verdict.header.image_digest;

  const rows = verdict.rows.map((row): VerdictRow => {
    if (row.result === 'BLOCKED') {
      inconclusive.push(`${row.id}: BLOCKED (cần người)`);
      return row;
    }
    if (row.result === 'FAIL') {
      if (foreignPrefix.test(`${row.steps} ${row.actual}`)) {
        inconclusive.push(`${row.id}: FAIL dựa trên dữ liệu vòng khác (tiền tố ${DATA_PREFIX(ctx.todoId, ctx.round)})`);
      }
      return row;
    }

    const refs = row.evidence.split(/[,;\s]+/).filter(Boolean);
    if (refs.length === 0) {
      failures.push(`${row.id}: PASS nhưng không có evidence`);
      return { ...row, result: 'FAIL' };
    }

    const checks = refs.map((ref) => ({ ref, ...checkEvidenceFile(ctx, ref) }));
    const usable = checks.filter((c): c is { ref: string; ok: true; path: string } => c.ok && typeof c.path === 'string');
    if (usable.length === 0) {
      failures.push(`${row.id}: PASS nhưng ${checks[0]?.why ?? 'evidence không đọc được'}`);
      return { ...row, result: 'FAIL' };
    }

    const spec = specById.get(row.id);
    const nonImageContents = usable
      .filter((u) => !IMAGE_EXT_RE.test(u.ref))
      .map((u) => readEvidenceContent(u.path))
      .join('\n');

    if (spec?.type === 'api') {
      const hasStatus = HTTP_STATUS_RE.test(nonImageContents);
      const bodyHashText = nonImageContents
        .replace(/x-intec-image-digest\s*[:=]\s*[^\s,;]+/gi, '')
        .replace(/\bimage_digest\s*[:=]\s*[^\s,;]+/gi, '');
      const hasHash = SHA256_RE.test(bodyHashText);
      const hasSummary = METHOD_REQ_RES_RE.test(nonImageContents);
      const digestMatch = DIGEST_HEADER_RE.exec(nonImageContents);
      if (!hasStatus || !hasHash || !hasSummary || !digestMatch) {
        failures.push(
          `${row.id}: API PASS thiếu bằng chứng (cần request/response, HTTP status, body sha256, x-intec-image-digest)`,
        );
        return { ...row, result: 'FAIL' };
      }
      if (expectedDigest && digestMatch[1] !== expectedDigest) {
        inconclusive.push(`${row.id}: x-intec-image-digest ${digestMatch[1]} ≠ ${expectedDigest}`);
        return row;
      }
      return row;
    }

    if (spec?.type === 'ui') {
      const hasImage = usable.some((u) => IMAGE_EXT_RE.test(u.ref));
      if (!hasImage) {
        failures.push(`${row.id}: UI PASS thiếu screenshot hợp lệ trong cửa sổ chạy`);
        return { ...row, result: 'FAIL' };
      }
      if (!hasDomEvidence(row, nonImageContents)) {
        failures.push(`${row.id}: UI PASS thiếu bằng chứng DOM/selector`);
        return { ...row, result: 'FAIL' };
      }
      return row;
    }

    if (isLoginRow(row) && !usable.some((u) => IMAGE_EXT_RE.test(u.ref))) {
      failures.push(`${row.id}: AC đăng nhập cần ảnh chụp màn hình`);
      return { ...row, result: 'FAIL' };
    }
    return row;
  });

  if (inconclusive.length) {
    return { overall: 'inconclusive', reasons: [...inconclusive, ...failures], rows };
  }
  const anyFail = rows.some((row) => row.result === 'FAIL');
  if (anyFail || verdict.overall === 'fail') {
    return { overall: 'fail', reasons: failures, rows };
  }
  if (verdict.overall !== 'pass') {
    return { overall: 'inconclusive', reasons: ['verdict không kết luận pass'], rows };
  }
  return { overall: 'pass', reasons: [], rows };
}
