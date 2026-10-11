// Runner: worktree dùng-một-lần, gọi `pi -p --skill ...`, lưu log + diff + exit code.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { finishRun } from "./dispatch.ts";
import { withTransaction } from "./db.ts";
import type { Queryable } from "./db.ts";
import type { Pool } from "pg";
import { transitionTask } from "./state.ts";

/**
 * Allowlist env cho tiến trình con. Mọi thứ khác (TASKDECK_JWT_SECRET, TYPESAFE_API_KEY,
 * DATABASE_URL) đều KHÔNG được truyền xuống.
 */
const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LANGUAGE",
  "TERM",
  "TMPDIR",
  "SHELL",
  "USER",
  "LOGNAME",
  "TZ",
] as const;

export function childEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

const activeRuns = new Set<string>();
export const activeRunIds = (): ReadonlySet<string> => activeRuns;

/**
 * Options cho mọi tiến trình con. stdin PHẢI là "ignore": `pi -p` đọc stdin khi stdin là pipe,
 * nên một pipe mở không bao giờ được ghi/đóng sẽ làm nó treo tới hết timeout.
 */
export function childSpawnOptions(cwd: string): {
  cwd: string;
  env: NodeJS.ProcessEnv;
  detached: true;
  stdio: ["ignore", "pipe", "pipe"];
} {
  return { cwd, env: childEnvironment(), detached: true, stdio: ["ignore", "pipe", "pipe"] };
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCommand(command: string, args: string[], cwd: string, timeoutMs = 60_000): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, childSpawnOptions(cwd));
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export interface PiSkillOptions {
  repoPath: string;
  worktreesRoot: string;
  baseRef: string;
  timeoutMs: number;
  /** Bỏ trống nghĩa là chạy pi với prompt thuần, không load skill (dùng cho pass review). */
  skillPath?: string;
  provider: string;
  model: string;
}

interface PiCapture {
  exitCode: number | null;
  timedOut: boolean;
  logPath: string;
}

/** Spawn một tiến trình pi detached, stream stdout/stderr vào log, kill cả process group khi quá hạn. */
async function spawnPi(
  args: string[],
  cwd: string,
  logPath: string,
  timeoutMs: number,
  onRunId?: string,
): Promise<PiCapture> {
  const stream = createWriteStream(logPath, { flags: "a" });
  try {
    const result = await new Promise<{ code: number | null; timedOut: boolean }>((resolve, reject) => {
      const child = spawn("pi", args, childSpawnOptions(cwd));
      const timer = setTimeout(() => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      }, timeoutMs);
      child.stdout.pipe(stream, { end: false });
      child.stderr.pipe(stream, { end: false });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, timedOut: false });
      });
      child.on("exit", () => clearTimeout(timer));
    });
    return { exitCode: result.code, timedOut: result.timedOut, logPath };
  } finally {
    if (onRunId) activeRuns.delete(onRunId);
    await new Promise<void>((resolve) => stream.end(resolve));
  }
}

export function buildSkillArgs(
  options: Pick<PiSkillOptions, "skillPath" | "provider" | "model">,
  name: string,
  prompt: string,
): string[] {
  const args = ["-p"];
  if (options.skillPath) args.push("--skill", options.skillPath);
  args.push(
    "--provider",
    options.provider,
    "--model",
    options.model,
    "--no-context-files",
    "--no-mcp",
    "--name",
    name,
    prompt,
  );
  return args;
}

export interface SkillRunResult {
  exitCode: number | null;
  timedOut: boolean;
  logPath: string;
  stdout: string;
  worktreePath: string;
}

/**
 * Chạy một skill trong worktree dùng-một-lần và trả về stdout (cần cho việc parse advice/review).
 * Worktree luôn được dọn sau khi xong: bước advise/review không cần giữ diff.
 */
export async function invokeSkill(
  options: PiSkillOptions,
  label: string,
  prompt: string,
): Promise<SkillRunResult> {
  const logDir = path.join(options.worktreesRoot, "_logs");
  await mkdir(logDir, { recursive: true });
  const slug = `${label}-${Date.now().toString(36)}`;
  const logPath = path.join(logDir, `${slug}.log`);
  const branch = `taskdeck/${slug}`;
  const worktreePath = path.join(options.worktreesRoot, slug);

  await runCommand("git", ["worktree", "add", "-B", branch, worktreePath, options.baseRef], options.repoPath);
  try {
    const capture = await spawnPi(buildSkillArgs(options, `taskdeck-${slug}`, prompt), worktreePath, logPath, options.timeoutMs);
    const stdout = await readFileOrEmpty(logPath);
    return { ...capture, stdout, worktreePath };
  } finally {
    await runCommand("git", ["worktree", "remove", "--force", worktreePath], options.repoPath);
    await runCommand("git", ["branch", "-D", branch], options.repoPath);
    await runCommand("git", ["worktree", "prune"], options.repoPath);
    await rm(worktreePath, { recursive: true, force: true });
  }
}

async function readFileOrEmpty(filePath: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

interface TaskContext {
  title: string;
  description: string;
  targetFiles: string[];
  advice: string | undefined;
}

export async function loadTaskContext(client: Queryable, taskId: string): Promise<TaskContext | undefined> {
  const result = await client.query<{ title: string; description: string; target_files: string[] }>(
    `SELECT r.title, r.description, r.target_files
       FROM tasks t
       JOIN task_revisions r ON r.task_id = t.id AND r.revision = t.current_revision
      WHERE t.id = $1`,
    [taskId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  const advice = await client.query<{ body: string }>(
    "SELECT body FROM advice_artifacts WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1",
    [taskId],
  );
  return { title: row.title, description: row.description, targetFiles: row.target_files, advice: advice.rows[0]?.body };
}

export function buildCookPrompt(context: TaskContext): string {
  const parts = [`Task: ${context.title}`, "", context.description.trim()];
  if (context.targetFiles.length > 0) {
    parts.push("", "Target files:", ...context.targetFiles.map((file) => `- ${file}`));
  }
  if (context.advice) {
    parts.push("", "Advice đã được người duyệt:", context.advice.slice(0, 20_000));
  }
  parts.push("", "Chỉ làm đúng phạm vi trên. --fast --skip-journal");
  return parts.join("\n");
}

async function captureDiff(worktreePath: string, logDir: string, runId: string): Promise<string | null> {
  const diff = await runCommand("git", ["diff", "HEAD"], worktreePath);
  const untracked = await runCommand("git", ["ls-files", "--others", "--exclude-standard"], worktreePath);
  if (diff.code !== 0 && untracked.code !== 0) return null;
  const diffPath = path.join(logDir, `${runId}.diff`);
  await writeFile(diffPath, ["## tracked", diff.stdout, "## untracked", untracked.stdout].join("\n"), "utf8");
  return diffPath;
}

export type CookOutcomeStatus = "succeeded" | "failed" | "killed";

export interface CookRunResult {
  status: CookOutcomeStatus;
  exitCode: number | null;
  worktreePath: string;
  logPath: string;
  diffRef: string | null;
  engine: string;
}

/** Chạy bước cook cho một run đã được dispatch, luôn cập nhật runs + tasks.status trước khi trả về. */
export async function runCook(pool: Pool, taskId: string, runId: string, options: PiSkillOptions): Promise<CookRunResult> {
  const logDir = path.join(options.worktreesRoot, "_logs");
  await mkdir(logDir, { recursive: true });
  const logPath = path.join(logDir, `${runId}.log`);

  const context = await loadTaskContext(pool, taskId);
  if (!context) throw new Error(`task ${taskId} has no current revision`);

  if (!options.skillPath) throw new Error("runCook cần skillPath của ak-cook");
  const short = `${taskId.slice(0, 8)}-${runId.slice(0, 8)}`;
  const branch = `taskdeck/${short}`;
  const worktreePath = path.join(options.worktreesRoot, short);
  const engine = `${options.provider}/${options.model}`;

  await runCommand("git", ["worktree", "add", "-B", branch, worktreePath, options.baseRef], options.repoPath);

  activeRuns.add(runId);
  const capture = await spawnPi(
    buildSkillArgs(options, `taskdeck-${short}`, buildCookPrompt(context)),
    worktreePath,
    logPath,
    options.timeoutMs,
    runId,
  );

  const status: CookOutcomeStatus = capture.timedOut ? "killed" : capture.exitCode === 0 ? "succeeded" : "failed";
  const diffRef = await captureDiff(worktreePath, logDir, runId);

  await withTransaction(pool, async (client) => {
    await finishRun(client, runId, {
      status,
      exitCode: capture.exitCode,
      logPath,
      ...(diffRef ? { diffRef } : {}),
    });
    const current = await client.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
    if (current.rows[0]?.status === "running") {
      await transitionTask(client, taskId, status === "succeeded" ? "succeeded" : "failed");
    }
  });

  if (status === "succeeded") {
    await runCommand("git", ["worktree", "remove", "--force", worktreePath], options.repoPath);
    await runCommand("git", ["branch", "-D", branch], options.repoPath);
    await runCommand("git", ["worktree", "prune"], options.repoPath);
    await rm(worktreePath, { recursive: true, force: true });
  }

  return { status, exitCode: capture.exitCode, worktreePath, logPath, diffRef, engine };
}

/** research-spike không cook: task succeeded với artifact advice là kết quả. */
export async function finalizeWithoutCook(pool: Pool, taskId: string, runId: string): Promise<void> {
  await withTransaction(pool, async (client) => {
    await finishRun(client, runId, { status: "succeeded", exitCode: 0 });
    const current = await client.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
    if (current.rows[0]?.status === "running") await transitionTask(client, taskId, "succeeded");
  });
}
