/**
 * IK-26 pilot tooling: a real read-only Mongo probe run from the preview's network
 * namespace (AC-11b / R-D11) and a measurement report (build time, image size, disk,
 * intec-preview.slice RAM) used to tune thresholds before rolling previews out.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type DockerPreviewRunner, listPreviewImages, previewImageTag, realDockerPreviewRunner } from './docker-preview.js';
import {
  PREVIEW_DEFAULT_BUILD, PREVIEW_DEFAULT_RUN, type PreviewProjectConfig,parseEnvFileContent, resolvePreviewFile, 
} from './preview-config.js';
import type { PreviewData } from './preview-lifecycle.js';
import { redactSecrets } from './preview-redact.js';
import {checkPreviewDiskPreflight, 
  DEFAULT_SLICE_CGROUP_PATH, DEFAULT_SLICE_MEMORY_MAX_BYTES, type DockerDiskInfo,listRunningPreviewTodoContainers,
  measureDockerDisk, readBuildDurations, readSliceStatus, 
} from './preview-stats.js';
import type { StatfsFn } from './verify.js';

export const PROBE_DEFAULT_IMAGE = 'mongo:7';
export const PROBE_COLLECTION = '__intec_ro_probe';
const PROBE_MARKER = 'INTEC_PROBE ';
const GB = 1024 ** 3;

/** Built-in roles that cannot write user data. Anything else is reported; known write roles fail the probe. */
const READ_ONLY_ROLES = new Set(['read', 'readAnyDatabase', 'clusterMonitor', 'hostManager']);
const WRITE_ROLES = new Set([
  'readWrite', 'readWriteAnyDatabase', 'dbOwner', 'dbAdmin', 'dbAdminAnyDatabase', 'userAdmin',
  'userAdminAnyDatabase', 'clusterAdmin', 'clusterManager', 'restore', 'root', '__system',
]);

export interface MongoUriInfo {
  scheme: 'mongodb' | 'mongodb+srv';
  hosts: string[];
  dbName: string;
  username: string | null;
}

/** Parses a Mongo URI into hosts, db and user without ever returning the password. */
export function parseMongoUri(uri: string): MongoUriInfo | null {
  const m = /^(mongodb(?:\+srv)?):\/\/(?:([^:@/]*)(?::[^@/]*)?@)?([^/?]+)(?:\/([^?]*))?/i.exec(uri.trim());
  if (!m) return null;
  const scheme = m[1].toLowerCase() === 'mongodb+srv' ? 'mongodb+srv' : 'mongodb';
  const hosts = m[3].split(',').map((h) => h.trim()).filter(Boolean)
    .map((h) => (scheme === 'mongodb' && !/:\d+$/.test(h) ? `${h}:27017` : h));
  const dbName = decodeURIComponent(m[4] ?? '').trim() || 'test';
  return { scheme, hosts, dbName, username: m[2] ? decodeURIComponent(m[2]) : null };
}

export interface ReachResult { target: string; ok: boolean; error?: string }

export interface MongoProbeResult {
  schemaVersion: '1';
  project: string;
  probedAt: string;
  network: string;
  image: string;
  readOnlyUriEnv: string;
  mongoHosts: string[];
  dbName: string;
  connected: boolean;
  canRead: boolean | null;
  canWrite: boolean;
  writeErrorCode: number | null;
  writeError: string | null;
  roles: string[];
  writeRoles: string[];
  unknownRoles: string[];
  reach: ReachResult[];
  verdict: 'pass' | 'fail' | 'error';
  detail: string;
}

/** mongosh script: connects with the URI from the container env, never from argv. */
export function buildProbeScript(opts: { uriEnv: string; dbName: string; targets: string[] }): string {
  return `
const out = { connected: false, canRead: null, canWrite: false, writeErrorCode: null, writeError: null, roles: [], reach: [], error: null };
try {
  const conn = new Mongo(process.env[${JSON.stringify(opts.uriEnv)}]);
  const db = conn.getDB(${JSON.stringify(opts.dbName)});
  const st = db.runCommand({ connectionStatus: 1 });
  out.connected = true;
  out.roles = ((st.authInfo || {}).authenticatedUserRoles || []).map((r) => r.role + '@' + r.db);
  try { db.getCollectionNames(); out.canRead = true; } catch (e) { out.canRead = false; }
  try {
    const coll = db.getCollection(${JSON.stringify(PROBE_COLLECTION)});
    const r = coll.insertOne({ probe: 'intec-ik26', at: new Date() });
    out.canWrite = true;
    try { coll.deleteOne({ _id: r.insertedId }); } catch (e) {}
  } catch (e) {
    out.writeErrorCode = typeof e.code === 'number' ? e.code : null;
    out.writeError = String(e.codeName || e.message || e).slice(0, 200);
  }
} catch (e) { out.error = String(e.message || e).slice(0, 300); }
const net = require('net');
// mongosh --eval has no top-level await: run the TCP checks in an async function and print on resolve.
async function reachAll(targets) {
  const res = [];
  for (const t of targets) {
    const i = t.lastIndexOf(':');
    res.push(await new Promise((resolve) => {
      const s = net.connect({ host: t.slice(0, i), port: Number(t.slice(i + 1)) });
      const done = (ok, error) => { s.destroy(); resolve(ok ? { target: t, ok } : { target: t, ok, error }); };
      s.setTimeout(3000, () => done(false, 'timeout'));
      s.on('connect', () => done(true));
      s.on('error', (e) => done(false, String(e.code || e.message)));
    }));
  }
  return res;
}
reachAll(${JSON.stringify(opts.targets)}).then((reach) => {
  out.reach = reach;
  print(${JSON.stringify(PROBE_MARKER)} + JSON.stringify(out));
});
`;
}

export function classifyRoles(roles: readonly string[]): { writeRoles: string[]; unknownRoles: string[] } {
  const writeRoles: string[] = [];
  const unknownRoles: string[] = [];
  for (const r of roles) {
    const name = r.split('@')[0];
    if (WRITE_ROLES.has(name)) writeRoles.push(r);
    else if (!READ_ONLY_ROLES.has(name)) unknownRoles.push(r);
  }
  return { writeRoles, unknownRoles };
}

export function probeResultsDir(home: string): string {
  return path.join(home, '.config', 'intec', 'preview-probes');
}

export function probeResultPath(home: string, project: string): string {
  return path.join(probeResultsDir(home), `${project}.json`);
}

export function readProbeResult(home: string, project: string): MongoProbeResult | null {
  try {
    return JSON.parse(fs.readFileSync(probeResultPath(home, project), 'utf-8')) as MongoProbeResult;
  } catch {
    return null;
  }
}

export interface RunMongoProbeOptions {
  home: string;
  project: string;
  config: PreviewProjectConfig;
  /** Probe from inside this todo's running preview container (shares its network namespace). */
  todoId?: number;
  image?: string;
  runner?: DockerPreviewRunner;
  now?: () => Date;
  save?: boolean;
}

export function runMongoReadOnlyProbe(opts: RunMongoProbeOptions): MongoProbeResult {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const image = opts.image ?? PROBE_DEFAULT_IMAGE;
  const uriEnv = opts.config.sharedDb?.mongo?.readOnlyUriEnv ?? '';
  const base: MongoProbeResult = {
    schemaVersion: '1', project: opts.project, probedAt: (opts.now ?? (() => new Date()))().toISOString(),
    network: opts.config.backendNetwork, image, readOnlyUriEnv: uriEnv, mongoHosts: [], dbName: '',
    connected: false, canRead: null, canWrite: false, writeErrorCode: null, writeError: null,
    roles: [], writeRoles: [], unknownRoles: [], reach: [], verdict: 'error', detail: '',
  };
  const finish = (r: MongoProbeResult): MongoProbeResult => {
    if (opts.save !== false) {
      fs.mkdirSync(probeResultsDir(opts.home), { recursive: true, mode: 0o700 });
      fs.writeFileSync(probeResultPath(opts.home, opts.project), `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
    }
    return r;
  };

  if (!uriEnv) return finish({ ...base, detail: 'thiếu sharedDb.mongo.readOnlyUriEnv trong khối preview:' });
  if (!opts.config.envFile) return finish({ ...base, detail: 'thiếu envFile trong khối preview:' });
  const envPath = resolvePreviewFile(opts.config.envFile, opts.home);
  if (!fs.existsSync(envPath)) return finish({ ...base, detail: `không thấy envFile ${envPath}` });
  const uri = parseEnvFileContent(fs.readFileSync(envPath, 'utf-8'))[uriEnv];
  const info = uri ? parseMongoUri(uri) : null;
  if (!uri || !info) return finish({ ...base, detail: `${uriEnv} không có trong envFile hoặc không phải URI mongodb://` });

  let network = opts.config.backendNetwork;
  if (opts.todoId !== undefined) {
    const c = listRunningPreviewTodoContainers(runner).find((x) => x.todoId === opts.todoId);
    if (!c) return finish({ ...base, mongoHosts: info.hosts, dbName: info.dbName, detail: `không có container preview đang chạy cho todo #${opts.todoId}` });
    network = `container:${c.containerName}`;
  }
  const targets = [...(info.scheme === 'mongodb' ? info.hosts : []), ...(opts.config.backendHost ? [opts.config.backendHost] : [])];
  const script = buildProbeScript({ uriEnv, dbName: info.dbName, targets });
  const res = runner.exec('docker', [
    'run', '--rm', '--network', network, '-e', uriEnv, '-e', 'HOME=/tmp',
    // Bypass the image entrypoint (it switches user, which needs capabilities we drop).
    '--entrypoint', 'mongosh', '--user', '65534:65534',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '512m', '--label', 'intec.probe=1',
    image, '--nodb', '--quiet', '--eval', script,
  ], { timeoutMs: 120_000, env: { [uriEnv]: uri } });

  const withMeta = { ...base, network, mongoHosts: info.hosts, dbName: info.dbName };
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith(PROBE_MARKER));
  if (!line) {
    const why = redactSecrets(`${res.stderr || res.stdout}`.trim().slice(-400), [uri]);
    return finish({ ...withMeta, detail: `probe không trả kết quả (exit ${res.code}): ${why}` });
  }
  let raw: {
    connected?: boolean; canRead?: boolean | null; canWrite?: boolean; writeErrorCode?: number | null;
    writeError?: string | null; roles?: string[]; reach?: ReachResult[]; error?: string | null;
  };
  try {
    raw = JSON.parse(line.slice(PROBE_MARKER.length));
  } catch {
    return finish({ ...withMeta, detail: 'không đọc được JSON từ probe' });
  }
  const roles = Array.isArray(raw.roles) ? raw.roles.map(String) : [];
  const { writeRoles, unknownRoles } = classifyRoles(roles);
  const r: MongoProbeResult = {
    ...withMeta,
    connected: raw.connected === true,
    canRead: typeof raw.canRead === 'boolean' ? raw.canRead : null,
    canWrite: raw.canWrite === true,
    writeErrorCode: typeof raw.writeErrorCode === 'number' ? raw.writeErrorCode : null,
    writeError: raw.writeError ? redactSecrets(String(raw.writeError), [uri]) : null,
    roles, writeRoles, unknownRoles,
    reach: Array.isArray(raw.reach) ? raw.reach : [],
  };
  if (!r.connected) {
    r.verdict = 'error';
    r.detail = `không kết nối được Mongo: ${redactSecrets(String(raw.error ?? 'unknown'), [uri])}`;
  } else if (r.canWrite) {
    r.verdict = 'fail';
    r.detail = `GHI ĐƯỢC vào ${info.dbName}.${PROBE_COLLECTION} bằng ${uriEnv}: credential KHÔNG read-only, dừng pilot và đổi user Mongo`;
  } else if (writeRoles.length > 0) {
    r.verdict = 'fail';
    r.detail = `insert bị chặn nhưng user có role ghi (${writeRoles.join(', ')}): thu hồi role trước khi chạy tiếp`;
  } else {
    r.verdict = 'pass';
    r.detail = `insert bị từ chối (code ${r.writeErrorCode ?? '?'}${r.writeError ? ` ${r.writeError}` : ''})`
      + (unknownRoles.length ? `; cần xem lại role lạ: ${unknownRoles.join(', ')}` : '');
  }
  return finish(r);
}

// ---------------------------------------------------------------------------
// Pilot measurement report

export interface PilotReport {
  schemaVersion: '1';
  project: string;
  generatedAt: string;
  builds: { count: number; p50Sec: number | null; p90Sec: number | null; maxSec: number | null; lastSec: number | null };
  images: { count: number; latestTag: string | null; latestSizeGb: number | null; maxSizeGb: number | null };
  disk: { freeGb: number | null; buildCacheGb: number | null; floorGb: number; requiredGb: number; ok: boolean };
  slice: { status: 'active' | 'none'; currentGb: number | null; peakGb: number | null; maxGb: number };
  probe: MongoProbeResult | null;
  todos: { total: number; verifiedPass: number; lastPassTodo: number | null };
  current: { previewTimeoutMin: number; buildMemoryGb: number; runMemoryGb: number; maxRunningPreviews: number };
  recommended: { previewTimeoutMin: number | null; diskFloorGb: number; maxRunningPreviews: number };
  dod: { measured: boolean; probePassed: boolean; e2ePassed: boolean; done: boolean };
  notes: string[];
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

function readSlicePeakBytes(cgroupCurrentPath: string): number | null {
  try {
    const v = Number(fs.readFileSync(path.join(path.dirname(cgroupCurrentPath), 'memory.peak'), 'utf-8').trim());
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

export interface PilotTodo { id: number; projects: string[]; preview?: Pick<PreviewData, 'lastTest'> }

export interface BuildPilotReportOptions {
  home: string;
  project: string;
  config: PreviewProjectConfig;
  floorGb: number;
  maxRunningPreviews: number;
  todos: readonly PilotTodo[];
  runner?: DockerPreviewRunner;
  statfs?: StatfsFn;
  cgroupPath?: string;
  disk?: DockerDiskInfo;
  now?: () => Date;
}

export function buildPilotReport(opts: BuildPilotReportOptions): PilotReport {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const durations = readBuildDurations(opts.home, opts.project);
  const sorted = [...durations].sort((a, b) => a - b);
  const builds = {
    count: durations.length,
    p50Sec: percentile(sorted, 50),
    p90Sec: percentile(sorted, 90),
    maxSec: sorted.length ? sorted[sorted.length - 1] : null,
    lastSec: durations.length ? durations[durations.length - 1] : null,
  };

  const prefix = `${previewImageTag(opts.project, 0, 0, '').split(':')[0]}:`;
  const imgs = listPreviewImages(runner).filter((i) => i.tag.startsWith(prefix));
  const sizes = imgs.map((i) => i.sizeBytes / GB);
  const images = {
    count: imgs.length,
    latestTag: imgs[0]?.tag ?? null,
    latestSizeGb: imgs.length ? round1(sizes[0]) : null,
    maxSizeGb: sizes.length ? round1(Math.max(...sizes)) : null,
  };

  const disk = opts.disk ?? measureDockerDisk({ floorGb: opts.floorGb, runner, statfs: opts.statfs });
  const pre = checkPreviewDiskPreflight({ freeGb: disk.freeGb, floorGb: opts.floorGb, imageSizeGb: images.maxSizeGb ?? 0 });

  const cgroupPath = opts.cgroupPath ?? DEFAULT_SLICE_CGROUP_PATH;
  const slice = readSliceStatus({ cgroupPath, runner });
  const sliceMaxGb = round1((slice.memoryMaxBytes || DEFAULT_SLICE_MEMORY_MAX_BYTES) / GB);
  const peak = slice.status === 'active' ? readSlicePeakBytes(cgroupPath) : null;

  const mine = opts.todos.filter((t) => t.projects.includes(opts.project));
  const passed = mine.filter((t) => t.preview?.lastTest?.verdict === 'pass');
  const probe = readProbeResult(opts.home, opts.project);

  const buildMem = opts.config.build?.memoryGb ?? PREVIEW_DEFAULT_BUILD.memoryGb;
  const runMem = opts.config.run?.memoryGb ?? PREVIEW_DEFAULT_RUN.memoryGb;
  const worst = builds.p90Sec !== null && builds.maxSec !== null ? Math.max(builds.p90Sec * 1.5, builds.maxSec * 1.2) : null;
  const recommended = {
    previewTimeoutMin: worst === null ? null : Math.max(10, Math.ceil(worst / 60 / 5) * 5),
    diskFloorGb: Math.max(25, Math.ceil((images.maxSizeGb ?? 0) * 3)),
    maxRunningPreviews: Math.max(1, Math.floor((sliceMaxGb - buildMem - 0.5) / runMem)),
  };

  const notes: string[] = [];
  if (builds.count < 3) notes.push(`mới có ${builds.count} lần build, cần >= 3 để chốt previewTimeoutMin`);
  if (recommended.previewTimeoutMin !== null && recommended.previewTimeoutMin > opts.config.previewTimeoutMin) {
    notes.push(`previewTimeoutMin hiện ${opts.config.previewTimeoutMin} < đề xuất ${recommended.previewTimeoutMin}: nâng lên để tránh timeout giả`);
  }
  if (recommended.diskFloorGb > opts.floorGb) notes.push(`nâng capacity.disk_floor_gb lên ${recommended.diskFloorGb} (image x3)`);
  if (recommended.maxRunningPreviews < opts.maxRunningPreviews) {
    notes.push(`max_running_previews ${opts.maxRunningPreviews} vượt sức chứa slice ${sliceMaxGb} GB: hạ về ${recommended.maxRunningPreviews}`);
  }
  if (slice.status !== 'active') notes.push('intec-preview.slice chưa active: số RAM slice không đo được');
  if (peak !== null && peak / GB > sliceMaxGb * 0.9) notes.push(`RAM đỉnh slice ${round1(peak / GB)} GB đã sát MemoryMax ${sliceMaxGb} GB`);
  if (!pre.ok) notes.push(`đĩa trống ${disk.freeGb} GB < yêu cầu ${pre.requiredGb} GB`);
  if (!probe) notes.push(`chưa chạy probe Mongo: intec preview probe ${opts.project}`);
  else if (probe.verdict !== 'pass') notes.push(`probe Mongo ${probe.verdict}: ${probe.detail}`);
  if (passed.length === 0) notes.push('chưa có todo nào của project tự verify pass');

  const dod = {
    measured: builds.count >= 1 && images.count >= 1,
    probePassed: probe?.verdict === 'pass',
    e2ePassed: passed.length >= 1,
    done: false,
  };
  dod.done = dod.measured && dod.probePassed && dod.e2ePassed;

  return {
    schemaVersion: '1',
    project: opts.project,
    generatedAt: (opts.now ?? (() => new Date()))().toISOString(),
    builds,
    images,
    disk: { freeGb: disk.freeGb, buildCacheGb: disk.buildCacheGb, floorGb: opts.floorGb, requiredGb: pre.requiredGb, ok: pre.ok },
    slice: {
      status: slice.status,
      currentGb: slice.memoryCurrentBytes === null ? null : round1(slice.memoryCurrentBytes / GB),
      peakGb: peak === null ? null : round1(peak / GB),
      maxGb: sliceMaxGb,
    },
    probe,
    todos: { total: mine.length, verifiedPass: passed.length, lastPassTodo: passed.length ? passed[passed.length - 1].id : null },
    current: {
      previewTimeoutMin: opts.config.previewTimeoutMin, buildMemoryGb: buildMem, runMemoryGb: runMem,
      maxRunningPreviews: opts.maxRunningPreviews,
    },
    recommended,
    dod,
    notes,
  };
}

const fmtSec = (s: number | null): string => (s === null ? '-' : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`);
const fmt = (v: number | null, unit = ''): string => (v === null ? '-' : `${v}${unit}`);
const tick = (ok: boolean): string => (ok ? '✅' : '❌');

export function renderPilotReport(r: PilotReport): string {
  const p = r.probe;
  const lines = [
    `# Báo cáo thí điểm IK-26: ${r.project}`,
    '',
    `Tạo lúc ${r.generatedAt}.`,
    '',
    '## Nghiệm thu (DoD)',
    '',
    `- ${tick(r.dod.measured)} Có số đo thật (build + image)`,
    `- ${tick(r.dod.probePassed)} Probe Mongo read-only từ mạng preview: ${p ? `${p.verdict}` : 'chưa chạy'}`,
    `- ${tick(r.dod.e2ePassed)} Ít nhất 1 todo tự verify pass (${r.todos.verifiedPass}/${r.todos.total} todo${r.todos.lastPassTodo ? `, gần nhất #${r.todos.lastPassTodo}` : ''})`,
    '',
    '## Số đo',
    '',
    '| Chỉ số | Giá trị |',
    '| --- | --- |',
    `| Số lần build | ${r.builds.count} |`,
    `| Build p50 / p90 / max | ${fmtSec(r.builds.p50Sec)} / ${fmtSec(r.builds.p90Sec)} / ${fmtSec(r.builds.maxSec)} |`,
    `| Image (mới nhất / lớn nhất) | ${fmt(r.images.latestSizeGb, ' GB')} / ${fmt(r.images.maxSizeGb, ' GB')} |`,
    `| Đĩa trống Docker / build cache | ${fmt(r.disk.freeGb, ' GB')} / ${fmt(r.disk.buildCacheGb, ' GB')} |`,
    `| Đĩa yêu cầu (preflight) | ${r.disk.requiredGb} GB ${r.disk.ok ? '' : '⚠️'} |`,
    `| intec-preview.slice | ${r.slice.status}, hiện ${fmt(r.slice.currentGb, ' GB')}, đỉnh ${fmt(r.slice.peakGb, ' GB')}, trần ${r.slice.maxGb} GB |`,
    '',
    '## Ngưỡng: hiện tại và đề xuất',
    '',
    '| Ngưỡng | Hiện tại | Đề xuất |',
    '| --- | --- | --- |',
    `| previewTimeoutMin | ${r.current.previewTimeoutMin} | ${fmt(r.recommended.previewTimeoutMin)} |`,
    `| capacity.disk_floor_gb | ${r.disk.floorGb} | ${r.recommended.diskFloorGb} |`,
    `| capacity.max_running_previews | ${r.current.maxRunningPreviews} | ${r.recommended.maxRunningPreviews} |`,
    '',
  ];
  if (p) {
    lines.push(
      '## Probe Mongo',
      '',
      `- Lúc ${p.probedAt}, mạng \`${p.network}\`, image \`${p.image}\`, env \`${p.readOnlyUriEnv}\`, db \`${p.dbName}\``,
      `- Kết nối: ${p.connected ? 'có' : 'không'}; đọc: ${p.canRead === null ? '-' : p.canRead ? 'được' : 'không'}; ghi: ${p.canWrite ? '**ĐƯỢC**' : 'bị chặn'}`,
      `- Role: ${p.roles.length ? p.roles.join(', ') : '-'}`,
      `- Đích chạm được: ${p.reach.length ? p.reach.map((x) => `${x.target} ${x.ok ? 'ok' : `lỗi (${x.error ?? '?'})`}`).join('; ') : '-'}`,
      `- Kết luận: ${p.verdict}. ${p.detail}`,
      '',
    );
  }
  if (r.notes.length) {
    lines.push('## Ghi chú', '', ...r.notes.map((n) => `- ${n}`), '');
  }
  return lines.join('\n');
}
