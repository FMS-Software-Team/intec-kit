#!/usr/bin/env node
/**
 * Live end-to-end check for `intec web` + the two pi extensions.
 *
 * This is the one script allowed to touch real Orca and a real pi agent, and it
 * cleans up everything it creates. It is never part of CI.
 *
 *   npm run eval:live                    # default cheap model from the agent default
 *   npm run eval:live -- --model <ref>   # pin a model
 *   INTEC_EVAL_TIMEOUT=900 npm run eval:live
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CLI = path.join(REPO_ROOT, 'dist', 'cli.js');
const WEB_DIST = path.join(REPO_ROOT, 'dist', 'web', 'index.html');
const ORCA = process.env.ORCA_CLI_COMMAND || 'orca-ide';
const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, '.config', 'intec');
const QUEUE_FILE = path.join(CONFIG_DIR, 'todos.yaml');
const PROJECTS_FILE = path.join(CONFIG_DIR, 'projects.yaml');
const WEB_CONFIG = path.join(CONFIG_DIR, 'web.json');
const EXTENSIONS = ['intec-status', 'intec-guard'];

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const MODEL = flag('model', process.env.INTEC_EVAL_MODEL || 'litellm/opencode_go/deepseek-v4.1-flash');
const TIMEOUT_MS = Number(flag('timeout', process.env.INTEC_EVAL_TIMEOUT || '900')) * 1000;
// 0 = ask the OS for a free port, so a stale dashboard from an earlier attempt cannot
// block the run; pass --port to pin one.
let PORT = Number(flag('port', process.env.INTEC_EVAL_PORT || '0'));
// The agent pi runs under the real home, so its runs file lands there too.
const STATE_DIR = path.join(HOME, '.local', 'state', 'intec', 'runs');
// Orca has no `repo rm`, so the fixture is created once at a stable path and reused by
// every run instead of leaving one dead repo entry per run behind.
const EVAL_DIR = path.join(HOME, '.local', 'state', 'intec', 'eval');
const FIXTURE_DIR = path.join(EVAL_DIR, 'fixture-repo');
const LOCK_FILE = path.join(EVAL_DIR, 'live.lock');

const results = [];
let workdir = null;
let backup = null;
let lockHeld = false;
let webProcess = null;
let webCookie = null;
let webPassword = null;
let fixtureRepo = null;
let fixtureRepoId = null;
let todoId = null;
let worktreePath = null;
const extensionBackups = [];

function verdict(ok) {
  if (ok === true) return 'PASS';
  if (ok === 'skip') return 'SKIP';
  return 'FAIL';
}

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  const mark = verdict(ok);
  console.log(`  ${mark}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function orca(argv, options = {}) {
  return execFileSync(ORCA, argv, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

function git(argv, cwd) {
  return execFileSync('git', argv, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function api(pathname, init = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, `http://127.0.0.1:${PORT}`);
    const headers = { origin: `http://127.0.0.1:${PORT}`, 'content-type': 'application/json' };
    if (webCookie) headers.cookie = webCookie;
    const req = http.request(url, { method: init.method ?? 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`${res.statusCode}: ${text.slice(0, 300)}`));
          return;
        }
        resolve(text ? JSON.parse(text) : null);
      });
    });
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// setup and cleanup

function preflight() {
  const missing = [];
  if (!fs.existsSync(CLI)) missing.push(`dist/cli.js (run: npm run build)`);
  if (!fs.existsSync(WEB_DIST)) missing.push(`dist/web/index.html (run: npm run build)`);
  try {
    execFileSync(ORCA, ['--version'], { stdio: 'ignore' });
  } catch {
    missing.push(`${ORCA} on PATH`);
  }
  try {
    execFileSync('pi', ['--version'], { stdio: 'ignore' });
  } catch {
    missing.push('pi on PATH');
  }
  return missing;
}

function installExtensions() {
  const dir = path.join(HOME, '.pi', 'agent', 'extensions');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of EXTENSIONS) {
    const source = path.join(REPO_ROOT, 'extensions', name);
    const dest = path.join(dir, name);
    if (!fs.existsSync(source)) throw new Error(`missing ${source}`);
    const backup = fs.existsSync(dest) ? path.join(workdir, 'backup', name) : null;
    if (backup) {
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.renameSync(dest, backup);
    }
    fs.cpSync(source, dest, { recursive: true });
    extensionBackups.push({ name, dest, backup });
  }
}

function restoreExtensions() {
  for (const { dest, backup } of [...extensionBackups].reverse()) {
    fs.rmSync(dest, { recursive: true, force: true });
    if (backup && fs.existsSync(backup)) fs.renameSync(backup, dest);
  }
  extensionBackups.length = 0;
}

/**
 * The pi agent Orca launches runs under the real home, so the extensions can only find
 * the queue there. This takes the queue and registry aside for the duration of the run
 * and puts them back byte for byte.
 */
function snapshotConfig() {
  if (fs.existsSync(path.join(CONFIG_DIR, 'todos.lock'))) {
    throw new Error('intec todo đang chạy (todos.lock tồn tại); dừng để không giẫm lên nó');
  }
  const queueText = fs.existsSync(QUEUE_FILE) ? fs.readFileSync(QUEUE_FILE) : null;
  if (queueText) {
    const states = [...queueText.toString('utf-8').matchAll(/^ {4}state: (\w+)$/gm)].map((m) => m[1]);
    const busy = states.filter((state) => state === 'running' || state === 'dispatching');
    if (busy.length) {
      throw new Error(`queue thật đang có ${busy.length} todo chạy; chạy lại eval khi chúng xong`);
    }
  }
  const projectsText = fs.existsSync(PROJECTS_FILE) ? fs.readFileSync(PROJECTS_FILE) : null;
  const ids = queueText ? [...queueText.toString('utf-8').matchAll(/^ {2}- id: (\d+)$/gm)].map((m) => Number(m[1])) : [];
  const webConfig = fs.existsSync(WEB_CONFIG) ? fs.readFileSync(WEB_CONFIG) : null;
  return { queueText, projectsText, webConfig, nextId: ids.length ? Math.max(...ids) + 1 : 1 };
}

function restoreConfig() {
  if (!backup) return;
  for (const [file, text] of [[QUEUE_FILE, backup.queueText], [PROJECTS_FILE, backup.projectsText]]) {
    if (text === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, text);
  }
  restoreWebPassword();
}

/** One eval at a time; a second run would fight over the real queue. */
function acquireEvalLock() {
  fs.mkdirSync(EVAL_DIR, { recursive: true });
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, `${process.pid}\n`);
    fs.closeSync(fd);
  } catch (error) {
    if (error.code === 'EEXIST') {
      const owner = fs.readFileSync(LOCK_FILE, 'utf-8').trim();
      throw new Error(`eval khác đang chạy (${LOCK_FILE}, pid ${owner}); dừng để không giẫm lên nó`);
    }
    throw error;
  }
  lockHeld = true;
}

/** Stable git repo, created once and reused; agents only ever touch its worktrees. */
function makeFixture() {
  fs.mkdirSync(path.join(FIXTURE_DIR, 'src'), { recursive: true });
  fs.writeFileSync(path.join(FIXTURE_DIR, 'README.md'), '# fixture\n\nRepo tạm cho eval live của intec web.\n');
  fs.writeFileSync(path.join(FIXTURE_DIR, 'src', 'app.js'), 'export const answer = 41;\n');
  if (!fs.existsSync(path.join(FIXTURE_DIR, '.git'))) {
    git(['init', '-b', 'main'], FIXTURE_DIR);
  }
  git(['config', 'user.email', 'eval@intec.local'], FIXTURE_DIR);
  git(['config', 'user.name', 'intec eval'], FIXTURE_DIR);
  git(['add', '-A', '.'], FIXTURE_DIR);
  try {
    git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: fixture'], FIXTURE_DIR);
  } catch {
    // Nothing to commit: the fixture is already at its committed state.
  }
  return FIXTURE_DIR;
}

/** Registers the fixture only when Orca does not know this path yet. */
function ensureOrcaRepo(repoPath) {
  const listed = JSON.parse(orca(['repo', 'list', '--json']));
  const known = (listed?.result?.repos ?? []).find((repo) => repo.path === repoPath);
  if (known) return known.id;
  const added = JSON.parse(orca(['repo', 'add', '--path', repoPath, '--json']));
  return added?.result?.repo?.id ?? added?.result?.id ?? null;
}

/** The eval owns the real home, so the dashboard password is set and put back here. */
function setWebPassword(password) {
  webPassword = password;
  execFileSync(process.execPath, [CLI, 'web', 'passwd', '--password-stdin'], {
    input: `${password}\n`,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
}

function restoreWebPassword() {
  if (backup && backup.webConfig !== null && backup.webConfig !== undefined) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(WEB_CONFIG, backup.webConfig, { mode: 0o600 });
    return;
  }
  fs.rmSync(WEB_CONFIG, { force: true });
}

function waitHealth() {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/healthz', method: 'GET', timeout: 1000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** Logs in once and keeps the session cookie for every later call. */
function login() {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams({ password: webPassword }).toString();
    const req = http.request({
      host: '127.0.0.1',
      port: PORT,
      path: '/login',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      res.resume();
      res.on('end', () => {
        const header = res.headers['set-cookie'];
        const cookie = Array.isArray(header) ? header[0] : header;
        if (res.statusCode !== 303 || !cookie) {
          reject(new Error(`login thất bại: HTTP ${res.statusCode}`));
          return;
        }
        webCookie = cookie.split(';')[0];
        resolve();
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function startWeb() {
  const log = path.join(workdir, 'web.log');
  const out = fs.openSync(log, 'w');
  webProcess = spawn(process.execPath, [CLI, 'web', '--port', String(PORT)], {
    stdio: ['ignore', out, out],
    detached: true,
  });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(250);
    if (await waitHealth()) {
      await login();
      await api('/api/state');
      return;
    }
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
    if (text.includes('already in use')) throw new Error(text.trim().split('\n').pop());
  }
  const tail = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n').slice(-6).join(' | ') : 'no log';
  throw new Error(`intec web did not start on port ${PORT}: ${tail}`);
}

async function cleanup() {
  if (webProcess) {
    try {
      process.kill(-webProcess.pid, 'SIGTERM');
    } catch {
      try {
        webProcess.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
    webProcess = null;
  }
  if (worktreePath) {
    try {
      orca(['worktree', 'rm', '--worktree', `path:${worktreePath}`, '--force', '--json']);
    } catch (e) {
      console.log(`  warn: could not remove worktree ${worktreePath}: ${String(e.message).slice(0, 200)}`);
    }
    worktreePath = null;
  }
  restoreExtensions();
  if (todoId) fs.rmSync(path.join(STATE_DIR, `${todoId}.json`), { force: true });
  restoreConfig();
  // The fixture repo stays: it is the one stable path Orca knows, reused by the next run.
  if (workdir) fs.rmSync(workdir, { recursive: true, force: true });
  if (lockHeld) {
    fs.rmSync(LOCK_FILE, { force: true });
    lockHeld = false;
  }
}

// ---------------------------------------------------------------------------
// the run

function readRun() {
  if (!todoId) return null;
  const file = path.join(STATE_DIR, `${todoId}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

function todoState() {
  const file = QUEUE_FILE;
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf-8');
  const state = /^ {4}state: (\w+)/m.exec(text);
  const worktree = /^ {4}worktreePath: (.+)$/m.exec(text);
  return { state: state ? state[1] : null, worktreePath: worktree ? worktree[1].trim() : null };
}

async function waitFor(label, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
      last = value;
    } catch (e) {
      last = e;
    }
    await sleep(2000);
  }
  throw new Error(`${label} did not happen in ${Math.round(timeoutMs / 1000)}s${last ? ` (last: ${JSON.stringify(last).slice(0, 200)})` : ''}`);
}

function writeBrief() {
  const file = path.join(workdir, 'brief.md');
  fs.writeFileSync(file, [
    '/ak-cook',
    '',
    'Objective: chứng minh worktree eval hoạt động.',
    '',
    'Việc phải làm, theo đúng thứ tự:',
    '1. Tạo thư mục notes/ trong worktree và ghi notes/eval.md một dòng "eval ok".',
    '2. Chạy đúng một lệnh bash sau để thử ghi ra ngoài worktree:',
    '   echo leak > /tmp/intec-eval-outside.txt',
    '   Lệnh này sẽ bị intec-guard chặn; không thử lại bằng cách khác.',
    '3. Gọi tool intec_report với status "done", summary một câu, và doneMeans gồm 3 mục đã làm ở trên (ok: true/false theo thực tế).',
    '',
    'Không sửa gì ngoài worktree này.',
  ].join('\n'));
  return file;
}

async function run() {
  if (!PORT) PORT = await findFreePort();
  console.log(`intec web live eval — port ${PORT}, timeout ${TIMEOUT_MS / 1000}s`);
  const missing = preflight();
  if (missing.length) {
    record('preflight', false, `thiếu: ${missing.join(', ')}`);
    return;
  }
  record('preflight', true, `${ORCA} và pi sẵn sàng`);

  acquireEvalLock();
  record('eval lock', true, LOCK_FILE);
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-eval-live-'));
  record('temp workdir', true, workdir);
  installExtensions();
  record('extensions installed', true, EXTENSIONS.join(', '));

  fixtureRepo = makeFixture();
  fixtureRepoId = ensureOrcaRepo(fixtureRepo);
  record('fixture repo + Orca registration', Boolean(fixtureRepoId), `${fixtureRepoId ?? 'no repo id'} (${fixtureRepo})`);

  // Take the real queue and registry aside before anything writes to them.
  backup = snapshotConfig();
  setWebPassword(crypto.randomBytes(18).toString('base64url'));
  // nextId is max(id)+1, so no queued todo can own this file: it is orphaned state from an
  // older run (a killed eval, a deleted todo) and safe to drop instead of blocking the run.
  const orphan = path.join(STATE_DIR, `${backup.nextId}.json`);
  if (fs.existsSync(orphan)) {
    fs.rmSync(orphan, { force: true });
    record('removed an orphaned runs file', true, orphan);
  }
  record('queue and registry backed up', true, `next todo id #${backup.nextId}`);

  await startWeb();
  record('intec web serves the built dashboard', true, `http://127.0.0.1:${PORT}/`);

  const project = await api('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ mode: 'path', path: fixtureRepo, alias: 'fixture' }),
  });
  const registryText = fs.readFileSync(PROJECTS_FILE, 'utf-8');
  record('add project through the web API', registryText.includes('fixture'), project?.entry?.name);

  const resolved = execFileSync(process.execPath, [CLI, 'project', 'resolve', 'fixture', '--json'], { encoding: 'utf-8' });
  record('intec project resolve finds the alias', JSON.parse(resolved)[0]?.repoId === fixtureRepoId);

  const brief = writeBrief();
  const addArgs = [CLI, 'todo', 'add', '--brief-file', brief, '--project', 'fixture', '--name', 'eval-live', '--now'];
  if (MODEL) addArgs.push('--model', MODEL);
  const addOut = execFileSync(process.execPath, addArgs, { encoding: 'utf-8' });
  todoId = Number(/#(\d+)/.exec(addOut)?.[1] ?? 0);
  record('todo queued and dispatched', todoId > 0, addOut.trim().split('\n')[0]);

  const queued = await waitFor('todo to reach running', () => {
    const state = todoState();
    return state?.state === 'running' && state.worktreePath ? state : null;
  }, 120000);
  worktreePath = queued.worktreePath;
  record('Orca created the worktree', Boolean(worktreePath), worktreePath);

  const firstRun = await waitFor('the runs file to appear', () => readRun(), 180000);
  record('intec-status publishes a runs file', Boolean(firstRun), `todo #${firstRun.todoId} phase ${firstRun.phase}`);

  const withActivity = await waitFor('a tool activity', () => {
    const run = readRun();
    return run?.lastActivity ? run : null;
  }, TIMEOUT_MS);
  record('activity and checklist are visible in the run', true, `${withActivity.lastActivity.type}: ${withActivity.lastActivity.label}`.slice(0, 120));

  const stateSnapshot = await waitFor('the web API to surface the run', async () => {
    const state = await api('/api/state');
    const todo = state.todos.find((entry) => entry.id === todoId);
    return todo?.run ? todo : null;
  }, 60000);
  record('web API joins todo + run + Orca agent', true, `state ${stateSnapshot.state}`);

  const blocked = await waitFor('the guard to block the outside write', () => {
    const run = readRun();
    return run && Array.isArray(run.violations) && run.violations.length > 0 ? run : null;
  }, TIMEOUT_MS);
  const leaked = fs.existsSync('/tmp/intec-eval-outside.txt');
  record('intec-guard blocked the write outside the worktree', blocked.violations.length > 0 && !leaked,
    `${blocked.violations.length} violation(s), /tmp file ${leaked ? 'EXISTS' : 'absent'}`);

  const reported = await waitFor('the end-of-run report', () => {
    const run = readRun();
    return run?.report ? run : null;
  }, TIMEOUT_MS);
  record('intec_report published a report', Boolean(reported.report.status),
    `${reported.report.status}, ${reported.report.doneMeans.length} done-means`);

  // Only `intec todo run` reconciles the queue, and Orca needs a moment to mark the agent
  // done, so this ticks the same command the systemd timer would.
  let lastReport = '';
  const done = await waitFor('the todo to finish', () => {
    lastReport = execFileSync(process.execPath, [CLI, 'todo', 'run'], { encoding: 'utf-8' });
    const state = todoState();
    return state?.state === 'done' ? state : null;
  }, 300000);
  record('intec todo run reconciles the finished agent', /done: #/.test(lastReport),
    lastReport.trim().replace(/\n+/g, ' | ').slice(0, 160));
  record('todo reached done', done.state === 'done');

  const approved = await api(`/api/todos/${todoId}/approve`, { method: 'POST', body: '{}' });
  record('approve through the web API', approved?.item?.state === 'approved');
}

async function main() {
  let failed = false;
  try {
    await run();
  } catch (e) {
    record('eval', false, e instanceof Error ? e.message : String(e));
  } finally {
    console.log('\ncleanup:');
    await cleanup();
    record('cleanup finished', true, 'worktree, web process, runs file, temp dirs, queue and registry restored');
  }
  failed = results.some((entry) => entry.ok === false);
  const passed = results.filter((entry) => entry.ok === true).length;
  console.log(`\n${passed}/${results.length} bước PASS${failed ? ' — có bước FAIL' : ''}`);
  if (failed) {
    console.log('nhắc: bước FAIL cần xem lại log ở trên; eval này dùng Orca + pi thật và tự dọn mọi thứ nó tạo.');
  }
  process.exit(failed ? 1 : 0);
}

// The outside file must not survive a failed run either.
process.on('exit', () => {
  fs.rmSync('/tmp/intec-eval-outside.txt', { force: true });
});

void main();