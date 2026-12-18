import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DockerExecResult, DockerPreviewRunner } from '../src/docker-preview.js';
import type { PreviewProjectConfig } from '../src/preview-config.js';
import {
  buildPilotReport, classifyRoles, parseMongoUri, probeResultPath, renderPilotReport, runMongoReadOnlyProbe,
} from '../src/preview-pilot.js';
import { recordBuildDuration } from '../src/preview-stats.js';

const URI = 'mongodb://demo_ro:s3cr3t-pass@mongo-1:27017,mongo-2/demo?authSource=admin';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-pilot-'));
  fs.writeFileSync(path.join(home, 'demo-web.env'), `DEMO_MONGO_RO_URI="${URI}"\nNEXT_PUBLIC_X=1\n`, { mode: 0o600 });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function config(overrides: Partial<PreviewProjectConfig> = {}): PreviewProjectConfig {
  return {
    previewBaseDomain: 'preview.local', proxyPort: 9543, backendNetwork: 'demo_application_default',
    backendHost: 'demo-be:50051', base: 'dev', healthPath: '/demo/login', testBackend: 'demo',
    envFile: path.join(home, 'demo-web.env'),
    sharedDb: { mongo: { requiredReadOnly: true, readOnlyUriEnv: 'DEMO_MONGO_RO_URI' } },
    previewTimeoutMin: 40, previewBuildQueueTimeoutMin: 180, previewKeepHours: 4, maxTestRounds: 3,
    build: { cpu: 2, memoryGb: 3 }, run: { cpu: 1.5, memoryGb: 2 },
    ...overrides,
  };
}

interface Call { args: string[]; env?: Record<string, string> }

function fakeRunner(handler: (args: string[]) => Partial<DockerExecResult>): { runner: DockerPreviewRunner; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    runner: {
      exec(_cmd, args, opts = {}) {
        calls.push({ args, env: opts.env });
        return { ok: true, code: 0, stdout: '', stderr: '', ...handler(args) };
      },
    },
  };
}

function probeOutput(o: Record<string, unknown>): string {
  return `some banner\nINTEC_PROBE ${JSON.stringify({
    connected: true, canRead: true, canWrite: false, writeErrorCode: 13, writeError: 'Unauthorized',
    roles: ['read@demo'], reach: [{ target: 'mongo-1:27017', ok: true }], error: null, ...o,
  })}\n`;
}

describe('parseMongoUri', () => {
  it('extracts hosts with default port, db and user without the password', () => {
    expect(parseMongoUri(URI)).toEqual({
      scheme: 'mongodb', hosts: ['mongo-1:27017', 'mongo-2:27017'], dbName: 'demo', username: 'demo_ro',
    });
  });
  it('defaults db to test and keeps srv hosts as is', () => {
    expect(parseMongoUri('mongodb+srv://u:p@cluster0.example.net/?retryWrites=true')).toMatchObject({
      scheme: 'mongodb+srv', hosts: ['cluster0.example.net'], dbName: 'test',
    });
  });
  it('rejects non-mongo URIs', () => {
    expect(parseMongoUri('postgres://x@y/z')).toBeNull();
  });
});

describe('classifyRoles', () => {
  it('separates write roles from unknown custom roles', () => {
    expect(classifyRoles(['read@demo', 'readWrite@demo', 'tmsReporter@admin'])).toEqual({
      writeRoles: ['readWrite@demo'], unknownRoles: ['tmsReporter@admin'],
    });
  });
});

describe('runMongoReadOnlyProbe', () => {
  it('passes when insert is rejected, keeps the URI out of argv and saves a 0600 result', () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: probeOutput({}) }));
    const res = runMongoReadOnlyProbe({ home, project: 'demo-web', config: config(), runner });
    expect(res.verdict).toBe('pass');
    expect(res.dbName).toBe('demo');
    expect(res.network).toBe('demo_application_default');
    const run = calls[0];
    expect(run.args.slice(0, 4)).toEqual(['run', '--rm', '--network', 'demo_application_default']);
    expect(run.args.join(' ')).not.toContain('s3cr3t-pass');
    expect(run.args).toContain('DEMO_MONGO_RO_URI');
    expect(run.env).toEqual({ DEMO_MONGO_RO_URI: URI });
    const script = run.args[run.args.length - 1];
    expect(script).toContain('"mongo-1:27017","mongo-2:27017","demo-be:50051"');
    const file = probeResultPath(home, 'demo-web');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf-8')).not.toContain('s3cr3t-pass');
  });

  it('fails red when the credential can write', () => {
    const { runner } = fakeRunner(() => ({ stdout: probeOutput({ canWrite: true, writeErrorCode: null, writeError: null }) }));
    const res = runMongoReadOnlyProbe({ home, project: 'demo-web', config: config(), runner });
    expect(res.verdict).toBe('fail');
    expect(res.detail).toContain('GHI ĐƯỢC');
  });

  it('fails when insert is blocked but the user still holds a write role', () => {
    const { runner } = fakeRunner(() => ({ stdout: probeOutput({ roles: ['readWrite@other'] }) }));
    const res = runMongoReadOnlyProbe({ home, project: 'demo-web', config: config(), runner });
    expect(res.verdict).toBe('fail');
    expect(res.writeRoles).toEqual(['readWrite@other']);
  });

  it('joins the running preview container network when --todo is given', () => {
    const { runner, calls } = fakeRunner((args) => (args[0] === 'ps'
      ? { stdout: `${JSON.stringify({ Names: 'intec-preview-demo-web-t7-r2', Image: 'img', Labels: 'intec.preview=1,intec.todo=7' })}\n` }
      : { stdout: probeOutput({}) }));
    const res = runMongoReadOnlyProbe({ home, project: 'demo-web', config: config(), runner, todoId: 7 });
    expect(res.network).toBe('container:intec-preview-demo-web-t7-r2');
    expect(calls[1].args.slice(2, 4)).toEqual(['--network', 'container:intec-preview-demo-web-t7-r2']);
  });

  it('errors without running docker when the read-only env is missing', () => {
    const { runner, calls } = fakeRunner(() => ({}));
    const res = runMongoReadOnlyProbe({
      home, project: 'demo-web', config: config({ sharedDb: { mongo: { requiredReadOnly: true, readOnlyUriEnv: 'NOPE' } } }), runner,
    });
    expect(res.verdict).toBe('error');
    expect(calls).toHaveLength(0);
  });

  it('redacts the URI from a failed run', () => {
    const { runner } = fakeRunner(() => ({ ok: false, code: 1, stderr: `MongoServerSelectionError ${URI}` }));
    const res = runMongoReadOnlyProbe({ home, project: 'demo-web', config: config(), runner });
    expect(res.verdict).toBe('error');
    expect(res.detail).not.toContain('s3cr3t-pass');
  });
});

describe('buildPilotReport', () => {
  function setup(): { runner: DockerPreviewRunner; cgroupPath: string } {
    for (const [i, sec] of [900, 1100, 1300, 1500].entries()) {
      recordBuildDuration(home, { project: 'demo-web', todoId: 7, round: i + 1, durationSec: sec, finishedAt: '2026-12-11T00:00:00Z' });
    }
    recordBuildDuration(home, { project: 'other', todoId: 9, round: 1, durationSec: 99999, finishedAt: '2026-12-11T00:00:00Z' });
    const cg = path.join(home, 'cg');
    fs.mkdirSync(cg);
    fs.writeFileSync(path.join(cg, 'memory.current'), String(4 * 1024 ** 3));
    fs.writeFileSync(path.join(cg, 'memory.peak'), String(7.5 * 1024 ** 3));
    const { runner } = fakeRunner((args) => {
      if (args[0] === 'info') return { stdout: 'systemd\n' };
      if (args[0] === 'images') {
        return {
          stdout: [
            { Repository: 'intec-preview/demo-web', Tag: 't7-r4-abc', ID: 'a', Size: 12 * 1024 ** 3 },
            { Repository: 'intec-preview/other', Tag: 't9-r1-def', ID: 'b', Size: 30 * 1024 ** 3 },
          ].map((o) => JSON.stringify(o)).join('\n'),
        };
      }
      return {};
    });
    return { runner, cgroupPath: path.join(cg, 'memory.current') };
  }

  it('computes measurements, recommendations and DoD from real data sources', () => {
    const { runner, cgroupPath } = setup();
    runMongoReadOnlyProbe({ home, project: 'demo-web', config: config(), runner: fakeRunner(() => ({ stdout: probeOutput({}) })).runner });
    const report = buildPilotReport({
      home, project: 'demo-web', config: config(), floorGb: 25, maxRunningPreviews: 3, runner, cgroupPath,
      disk: { dockerRootDir: '/var/lib/docker', freeGb: 80, buildCacheGb: 6, floorGb: 25, perTodoDelta: {} },
      todos: [
        { id: 7, projects: ['demo-web'], preview: { lastTest: { verdict: 'pass', sha: 's', imageDigest: 'd', at: 'x', counted: true } } },
        { id: 8, projects: ['demo-web'] },
        { id: 9, projects: ['other'], preview: { lastTest: { verdict: 'pass', sha: 's', imageDigest: 'd', at: 'x', counted: true } } },
      ],
    });
    expect(report.builds).toEqual({ count: 4, p50Sec: 1100, p90Sec: 1500, maxSec: 1500, lastSec: 1500 });
    expect(report.images).toMatchObject({ count: 1, latestSizeGb: 12, maxSizeGb: 12 });
    expect(report.slice).toMatchObject({ status: 'active', currentGb: 4, peakGb: 7.5, maxGb: 10 });
    expect(report.disk).toMatchObject({ requiredGb: 36, ok: true });
    // max(1500*1.5, 1500*1.2)=2250s=37.5min -> rounded up to 40
    expect(report.recommended).toEqual({ previewTimeoutMin: 40, diskFloorGb: 36, maxRunningPreviews: 3 });
    expect(report.todos).toEqual({ total: 2, verifiedPass: 1, lastPassTodo: 7 });
    expect(report.dod).toEqual({ measured: true, probePassed: true, e2ePassed: true, done: true });
    expect(report.notes.some((n) => n.includes('disk_floor_gb lên 36'))).toBe(true);
    const md = renderPilotReport(report);
    expect(md).toContain('# Báo cáo thí điểm IK-26: demo-web');
    expect(md).toContain('| Build p50 / p90 / max | 18m20s / 25m00s / 25m00s |');
    expect(md).not.toContain('s3cr3t-pass');
  });

  it('reports what is still missing before the pilot can close', () => {
    const { runner } = fakeRunner(() => ({ ok: false, code: 1 }));
    const report = buildPilotReport({
      home, project: 'demo-web', config: config({ run: { cpu: 1.5, memoryGb: 3 } }), floorGb: 25, maxRunningPreviews: 3, runner,
      cgroupPath: path.join(home, 'missing', 'memory.current'),
      disk: { dockerRootDir: null, freeGb: null, buildCacheGb: null, floorGb: 25, perTodoDelta: {} }, todos: [],
    });
    expect(report.dod.done).toBe(false);
    expect(report.recommended.maxRunningPreviews).toBe(2);
    expect(report.notes).toEqual(expect.arrayContaining([
      'mới có 0 lần build, cần >= 3 để chốt previewTimeoutMin',
      'chưa chạy probe Mongo: intec preview probe demo-web',
      'chưa có todo nào của project tự verify pass',
    ]));
  });
});
