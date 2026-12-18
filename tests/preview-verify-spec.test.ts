import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DATA_PREFIX,
  REQUIRED_VERDICT_FIELDS,
  enforceEvidence,
  parseVerdict,
  validateVerifySpec,
  type EvidenceContext,
  type VerifySpecItem,
} from '../src/preview-verify-spec.js';

let dir: string;
const SHA = 'abc123def4567890abc123def4567890abc123de';
const BASE_SHA = '111222333444555666777888999000aaabbbcccd';
const IMG_DIGEST = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const CTX_DIGEST = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
const BODY_HASH = 'a'.repeat(64);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-verify-spec-'));
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function buildVerdictText(
  overrides: Partial<Record<string, string>> = {},
  rows: string[] = [
    '| AC-API-1 | PASS | GET /healthz | evidence/api.log | 200 OK | 200 OK with digest |',
    '| AC-UI-1 | PASS | Open / and inspect heading | evidence/ui.png evidence/dom.txt | Heading visible | h1 rendered |',
  ],
): string {
  const fields: Record<string, string> = {
    todo: '116',
    project: 'demo-web',
    branch: 'feat/116',
    tested_sha: SHA,
    preview_host: 'demo-web.t116.10.0.0.5.sslip.io',
    image_digest: IMG_DIGEST,
    context_digest: CTX_DIGEST,
    round: '1',
    tester_model: 'litellm/test',
    test_account: 'qa-bot',
    time: '2026-12-10T00:05:00.000Z',
    be_sha: 'be123456',
    be_image_digest: 'sha256:be0000',
    schema_fingerprint: 'schema-v1',
    base_sha: BASE_SHA,
    submodules: 'none',
    tls: 'caddy-internal',
    lint: 'pass',
    env_fingerprint: '0123456789abcdef',
    data_prefix: DATA_PREFIX(116, 1),
    db_state: 'shared',
    not_tested: 'none',
    overall: 'pass',
    ...overrides,
  };
  const headerLines = Object.entries(fields)
    .filter(([, v]) => v !== '__OMIT__')
    .map(([k, v]) => `${k}: ${v}`);
  return [
    ...headerLines,
    '',
    '| AC | Result | Steps | Evidence | Expected | Actual |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

function writeFreshFile(rel: string, content: string | Buffer, mtimeMs: number): void {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  const t = new Date(mtimeMs);
  fs.utimesSync(full, t, t);
}

describe('preview-verify-spec (AC-36, AC-37, AC-38)', () => {
  it('AC-37: rejects all 4 malformed brief cases as inconclusive + blocked · verify-spec', () => {
    const missingBlock = 'Just a markdown brief without any verify fence.';
    const r1 = validateVerifySpec(missingBlock);
    expect(r1).toMatchObject({ ok: false, verdict: 'inconclusive', blockedReason: 'verify-spec' });

    const invalidYaml = '```yaml verify\nverify:\n  - id: AC-1\n    type: [unclosed\n```';
    const r2 = validateVerifySpec(invalidYaml);
    expect(r2).toMatchObject({ ok: false, verdict: 'inconclusive', blockedReason: 'verify-spec' });

    const unknownType = [
      '```yaml verify',
      'verify:',
      '  - id: AC-1',
      '    type: unit',
      '    cmd: npm test',
      '```',
    ].join('\n');
    const r3 = validateVerifySpec(unknownType);
    expect(r3).toMatchObject({ ok: false, verdict: 'inconclusive', blockedReason: 'verify-spec' });

    const missingId = [
      '```yaml verify',
      'verify:',
      '  - type: api',
      '    method: GET',
      '    path: /healthz',
      '    expectStatus: 200',
      '```',
    ].join('\n');
    const r4a = validateVerifySpec(missingId);
    expect(r4a).toMatchObject({ ok: false, verdict: 'inconclusive', blockedReason: 'verify-spec' });

    const missingType = [
      '```yaml verify',
      'verify:',
      '  - id: AC-1',
      '    method: GET',
      '    path: /healthz',
      '```',
    ].join('\n');
    const r4b = validateVerifySpec(missingType);
    expect(r4b).toMatchObject({ ok: false, verdict: 'inconclusive', blockedReason: 'verify-spec' });
  });

  it('AC-37: parses valid ```yaml verify brief with api and ui items', () => {
    const validBrief = [
      '# Feature brief',
      '```yaml verify',
      'verify:',
      '  - id: AC-API-1',
      '    type: api',
      '    method: GET',
      '    path: /healthz',
      '    expectStatus: 200',
      '    jsonPath: $.commit',
      '    auth: none',
      '  - id: AC-UI-1',
      '    type: ui',
      '    steps:',
      '      - Open /',
      '    selector: "[data-testid=preview-title]"',
      '    expectText: Intec Preview Fixture',
      '    screenshot: true',
      '```',
    ].join('\n');

    const res = validateVerifySpec(validBrief);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.items).toHaveLength(2);
      expect(res.items[0]).toMatchObject({ id: 'AC-API-1', type: 'api', method: 'GET', expectStatus: 200 });
      expect(res.items[1]).toMatchObject({ id: 'AC-UI-1', type: 'ui', selector: '[data-testid=preview-title]' });
    }
  });

  it('AC-36: marks verdict inconclusive on missing backend/schema fields, schema drift across rounds, or missing/mismatched base_sha', () => {
    const now = Date.now();
    const ctx: EvidenceContext = {
      dir,
      startMs: now - 10_000,
      endMs: now,
      expectedSha: SHA,
      expectedImageDigest: IMG_DIGEST,
      expectedContextDigest: CTX_DIGEST,
      expectedBaseSha: BASE_SHA,
      todoId: 116,
      round: 1,
    };

    writeFreshFile(
      'evidence/api.log',
      `GET /healthz\nHTTP/1.1 200 OK\nx-intec-image-digest: ${IMG_DIGEST}\nbody_sha256: ${BODY_HASH}\n`,
      now - 2_000,
    );
    writeFreshFile('evidence/ui.png', Buffer.from('fakepngdata'), now - 2_000);
    writeFreshFile('evidence/dom.txt', 'selector [data-testid=preview-title] rendered text Intec Preview Fixture', now - 2_000);

    expect(REQUIRED_VERDICT_FIELDS).toContain('be_image_digest');
    expect(REQUIRED_VERDICT_FIELDS).toContain('be_sha');
    expect(REQUIRED_VERDICT_FIELDS).toContain('schema_fingerprint');
    expect(REQUIRED_VERDICT_FIELDS).toContain('base_sha');

    // (a) Missing be_image_digest / be_sha / schema_fingerprint -> inconclusive
    for (const missingField of ['be_image_digest', 'be_sha', 'schema_fingerprint']) {
      const parsed = parseVerdict(buildVerdictText({ [missingField]: '__OMIT__' }));
      expect(parsed.missing).toContain(missingField);
      const out = enforceEvidence(parsed, ctx);
      expect(out.overall).toBe('inconclusive');
    }

    // (b) Schema fingerprint drift between round 1 and round 2 -> inconclusive
    const round2Ctx: EvidenceContext = {
      ...ctx,
      round: 2,
      baseline: {
        beSha: 'be123456',
        beImageDigest: 'sha256:be0000',
        schemaFingerprint: 'schema-v1',
      },
    };
    const driftedParsed = parseVerdict(
      buildVerdictText({
        round: '2',
        data_prefix: DATA_PREFIX(116, 2),
        schema_fingerprint: 'schema-v2-changed',
      }),
    );
    const driftOut = enforceEvidence(driftedParsed, round2Ctx);
    expect(driftOut.overall).toBe('inconclusive');
    expect(driftOut.reasons.some((r) => /schema_fingerprint/i.test(r))).toBe(true);

    // (c) Post-rebase base_sha must match expectedBaseSha
    const badBase = parseVerdict(buildVerdictText({ base_sha: '0000000000000000' }));
    expect(enforceEvidence(badBase, ctx).overall).toBe('inconclusive');

    const goodBase = parseVerdict(buildVerdictText());
    expect(enforceEvidence(goodBase, ctx).overall).toBe('pass');
  });

  it('AC-38: downgrades PASS to FAIL when api or ui evidence is missing/stale/empty, and accepts complete evidence', () => {
    const now = Date.now();
    const specItems: VerifySpecItem[] = [
      { id: 'AC-API-1', type: 'api', method: 'GET', path: '/healthz', expectStatus: 200 },
      { id: 'AC-UI-1', type: 'ui', steps: ['Open /'], selector: '[data-testid=preview-title]' },
    ];
    const ctx: EvidenceContext = {
      dir,
      startMs: now - 10_000,
      endMs: now,
      expectedSha: SHA,
      expectedImageDigest: IMG_DIGEST,
      expectedContextDigest: CTX_DIGEST,
      expectedBaseSha: BASE_SHA,
      todoId: 116,
      round: 1,
    };

    // Valid UI evidence first so we isolate API failure cases
    writeFreshFile('evidence/ui.png', Buffer.from('fakepngdata'), now - 2_000);
    writeFreshFile('evidence/dom.txt', 'selector [data-testid=preview-title] rendered', now - 2_000);

    // API missing x-intec-image-digest -> downgraded to FAIL
    writeFreshFile('evidence/api.log', `GET /healthz\nHTTP/1.1 200 OK\nsha256: ${BODY_HASH}\n`, now - 2_000);
    let out = enforceEvidence(parseVerdict(buildVerdictText()), ctx, specItems);
    expect(out.overall).toBe('fail');
    expect(out.rows.find((r) => r.id === 'AC-API-1')?.result).toBe('FAIL');

    // API missing body sha256 -> downgraded to FAIL
    writeFreshFile('evidence/api.log', `GET /healthz\nHTTP/1.1 200 OK\nx-intec-image-digest: ${IMG_DIGEST}\n`, now - 2_000);
    out = enforceEvidence(parseVerdict(buildVerdictText()), ctx, specItems);
    expect(out.overall).toBe('fail');

    // API missing HTTP status -> downgraded to FAIL
    writeFreshFile('evidence/api.log', `GET /healthz\nsha256: ${BODY_HASH}\nx-intec-image-digest: ${IMG_DIGEST}\n`, now - 2_000);
    out = enforceEvidence(parseVerdict(buildVerdictText()), ctx, specItems);
    expect(out.overall).toBe('fail');

    // Now make API valid and test UI failure cases
    writeFreshFile(
      'evidence/api.log',
      `GET /healthz\nHTTP/1.1 200 OK\nsha256: ${BODY_HASH}\nx-intec-image-digest: ${IMG_DIGEST}\n`,
      now - 2_000,
    );

    // UI 0-byte screenshot -> FAIL
    writeFreshFile('evidence/ui.png', Buffer.alloc(0), now - 2_000);
    out = enforceEvidence(parseVerdict(buildVerdictText()), ctx, specItems);
    expect(out.overall).toBe('fail');
    expect(out.rows.find((r) => r.id === 'AC-UI-1')?.result).toBe('FAIL');

    // UI stale screenshot (outside test window) -> FAIL
    writeFreshFile('evidence/ui.png', Buffer.from('fakepngdata'), now - 120_000);
    out = enforceEvidence(parseVerdict(buildVerdictText()), ctx, specItems);
    expect(out.overall).toBe('fail');

    // UI missing DOM check -> FAIL
    writeFreshFile('evidence/ui.png', Buffer.from('fakepngdata'), now - 2_000);
    writeFreshFile('evidence/dom.txt', 'nothing useful here', now - 2_000);
    const noDomVerdict = parseVerdict(
      buildVerdictText({}, [
        '| AC-API-1 | PASS | GET /healthz | evidence/api.log | 200 OK | 200 OK |',
        '| AC-UI-1 | PASS | open page | evidence/ui.png evidence/dom.txt | works | ok |',
      ]),
    );
    out = enforceEvidence(noDomVerdict, ctx, specItems);
    expect(out.overall).toBe('fail');

    // Complete API + UI evidence -> PASS
    writeFreshFile('evidence/dom.txt', 'selector [data-testid=preview-title] element visible', now - 2_000);
    out = enforceEvidence(parseVerdict(buildVerdictText()), ctx, specItems);
    expect(out.overall).toBe('pass');
    expect(out.rows.every((r) => r.result === 'PASS')).toBe(true);
  });
});
