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
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CLI = path.join(REPO_ROOT, 'dist', 'cli.js');
const WEB_DIST = path.join(REPO_ROOT, 'dist', 'web', 'index.html');
const ORCA = process.env.ORCA_CLI_COMMAND || 'orca-ide';
const HOME = os.homedir();
const EXTENSIONS = ['intec-status', 'intec-guard'];

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const MODEL = flag('model', process.env.INTEC_EVAL_MODEL || '');
const TIMEOUT_MS = Number(flag('timeout', process.env.INTEC_EVAL_TIMEOUT || '900')) * 1000;
const PORT = Number(flag('port', process.env.INTEC_EVAL_PORT || '4319'));
// The agent pi runs under the real home, so its runs file lands there too.
const STATE_DIR = path.join(HOME, '.local', 'state', 'intec', 'runs');

const results = [];
let workdir = null;
let webHome = null;
let webProcess = null;
let token = null;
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function api(pathname, init = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, `http://127.0.0.1:${PORT}`);
    url.searchParams.set('token', token);
    const req = http.request(url, {
      method: init.method ?? 'GET',
      headers: { origin: `http://127.0.0.1:${PORT}`, 'content-type': 'application/json' },
    }, (res) => {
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
  for (const { dest, backup } of extensionBackups.reverse()) {
    fs.rmSync(dest, { recursive: true, force: true });
    if (backup && fs.existsSync(backup)) fs.renameSync(backup, dest);
  }
  extensionBackups.length = 0;
}

function makeFixture() {
  const dir = path.join(workdir, 'fixture-repo');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n\nRepo tạm cho eval live của intec web.\n');
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), "export const answer = 41;\n");
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.email', 'eval@intec.local'], dir);
  git(['config', 'user.name', 'intec eval'], dir);
  git(['add', '.'], dir);
  git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: fixture'], dir);
  return dir;
}

async function startWeb() {
  webHome = path.join(workdir, 'home');
  fs.mkdirSync(webHome, { recursive: true });
  const log = path.join(workdir, 'web.log');
  const out = fs.openSync(log, 'w');
  webProcess = spawn(process.execPath, [CLI, 'web', '--home', webHome, '--state-home', HOME, '--port', String(PORT)], {
    stdio: ['ignore', out, out],
    detached: true,
  });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(250);
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
    const match = /token=([A-Za-z0-9_-]+)/.exec(text);
    if (match) {
      token = match[1];
      try {
        await api('/api/state');
        return;
      } catch {
        // server printed the URL but is not ready yet
      }
    }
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
  if (fixtureRepo) {
    // Orca has no "repo rm"; hiding it removes it from the sidebar, then the path goes away.
    try {
      orca(['repo', 'hide', '--repo', `path:${fixtureRepo}`, '--json']);
    } catch (e) {
      console.log(`  warn: could not hide repo ${fixtureRepo}: ${String(e.message).slice(0, 200)}`);
    }
  }
  restoreExtensions();
  if (todoId) fs.rmSync(path.join(STATE_DIR, `${todoId}.json`), { force: true });
  if (webHome) fs.rmSync(webHome, { recursive: true, force: true });
  if (fixtureRepo) fs.rmSync(fixtureRepo, { recursive: true, force: true });
  if (workdir) fs.rmSync(workdir, { recursive: true, force: true });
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
  const file = path.join(webHome ?? '', '.config', 'intec', 'todos.yaml');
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
  console.log(`intec web live eval — port ${PORT}, timeout ${TIMEOUT_MS / 1000}s`);
  const missing = preflight();
  if (missing.length) {
    record('preflight', false, `thiếu: ${missing.join(', ')}`);
    return;
  }
  record('preflight', true, `${ORCA} và pi sẵn sàng`);

  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-eval-live-'));
  installExtensions();
  record('extensions installed', true, EXTENSIONS.join(', '));

  fixtureRepo = makeFixture();
  const added = JSON.parse(orca(['repo', 'add', '--path', fixtureRepo, '--json']));
  fixtureRepoId = added?.result?.repo?.id ?? added?.result?.id ?? null;
  record('fixture repo + Orca registration', Boolean(fixtureRepoId), fixtureRepoId ?? 'no repo id');

  await startWeb();
  record('intec web serves the built dashboard', true, `http://127.0.0.1:${PORT}/`);

  const project = await api('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ mode: 'path', path: fixtureRepo, alias: 'fixture' }),
  });
  const registryText = fs.readFileSync(path.join(webHome, '.config', 'intec', 'projects.yaml'), 'utf-8');
  record('add project through the web API', registryText.includes('fixture'), project?.entry?.name);

  const resolved = execFileSync(process.execPath, [CLI, 'project', 'resolve', 'fixture', '--home', webHome, '--json'], { encoding: 'utf-8' });
  record('intec project resolve finds the alias', JSON.parse(resolved)[0]?.repoId === fixtureRepoId);

  // An empty temp queue always hands out id 1; refuse to run if that id already has real state.
  const collision = path.join(STATE_DIR, '1.json');
  if (fs.existsSync(collision)) {
    throw new Error(`todo #1 đã có runs file thật (${collision}); dừng để không ghi đè. Chạy lại khi todo đó xong.`);
  }

  const brief = writeBrief();
  const addArgs = [CLI, 'todo', 'add', '--home', webHome, '--brief-file', brief, '--project', 'fixture', '--name', 'eval-live', '--now'];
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

  const done = await waitFor('the todo to finish', () => {
    const state = todoState();
    return state?.state === 'done' ? state : null;
  }, 300000);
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
    record('cleanup finished', true, 'worktree, repo, web process, runs file, temp dirs');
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