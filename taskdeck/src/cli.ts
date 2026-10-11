#!/usr/bin/env node
// taskdeck CLI: create / route / advise / review / approve / status / run / user / migrate / serve
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { AuthorizationError, authenticate, createUser, requireApprover } from "./auth.ts";
import { evaluateApproval, grantApproval, sha256Hex } from "./approval.ts";
import { config } from "./config.ts";
import { createPool, migrate, newId, withTransaction } from "./db.ts";
import { dispatchRun, reconcileOrphanedRuns, runEngineLabel } from "./dispatch.ts";
import type { Pool } from "pg";
import { decideRoute, routeTask } from "./jev.ts";
import type { Route, RouteAnswers } from "./jev.ts";
import { reviewOutcome } from "./review.ts";
import { activeRunIds, finalizeWithoutCook, invokeSkill, loadTaskContext, runCook } from "./runner.ts";
import { buildServer } from "./server.ts";
import { transitionTask } from "./state.ts";
import { createTask } from "./tasks.ts";

const CLI_OPTIONS = {
  title: { type: "string" },
  description: { type: "string" },
  "target-file": { type: "string", multiple: true },
  "depends-on": { type: "string", multiple: true },
  route: { type: "string" },
  as: { type: "string" },
  username: { type: "string" },
  password: { type: "string" },
  role: { type: "string" },
} as const;

function parse(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, options: CLI_OPTIONS });
}

async function readPassword(flag?: string): Promise<string> {
  if (flag) return flag;
  if (process.env["TASKDECK_PASSWORD"]) return process.env["TASKDECK_PASSWORD"];
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question("password: ")).trim();
  } finally {
    rl.close();
  }
}

function skillOptions(skillPath?: string) {
  return {
    repoPath: config.repoPath,
    worktreesRoot: config.worktreesRoot,
    baseRef: config.baseRef,
    timeoutMs: config.runTimeoutMs,
    provider: config.engine.provider,
    model: config.engine.model,
    ...(skillPath ? { skillPath } : {}),
  };
}

function advisePrompt(context: { title: string; description: string; targetFiles: string[] }): string {
  const files = context.targetFiles.length > 0 ? `\n\nTarget files:\n${context.targetFiles.map((f) => `- ${f}`).join("\n")}` : "";
  return `Reframe thành outcome contract và tìm gap/dependency cho task sau.\n\nTitle: ${context.title}\n\n${context.description}${files}`;
}

function reviewPrompt(context: { title: string; description: string; advice: string | undefined }): string {
  return [
    "Đọc task và advice dưới đây, rồi trả về DUY NHẤT một JSON array các finding.",
    'Mỗi item: {"kind":"gap"|"dependency"|"risk","severity":"info"|"warn"|"blocker","detail":"..."}',
    "Dùng severity=blocker chỉ khi không thể bắt đầu implement nếu chưa giải quyết.",
    "",
    `Title: ${context.title}`,
    "",
    context.description,
    "",
    "Advice:",
    context.advice ?? "(không có)",
  ].join("\n");
}

async function runAdvise(pool: Pool, taskId: string): Promise<number> {
  const state = await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId]);
  if (state.rows[0]?.status !== "preparing") {
    console.error(`task is ${state.rows[0]?.status ?? "missing"}, expected preparing`);
    return 1;
  }
  const context = await loadTaskContext(pool, taskId);
  if (!context) {
    console.error("task has no current revision");
    return 1;
  }

  const result = await invokeSkill(skillOptions(config.engine.adviseSkillPath), "advise", advisePrompt(context));
  console.log(`advise exit=${result.exitCode} log=${result.logPath}`);
  if (result.exitCode !== 0 || result.stdout.trim() === "") {
    await withTransaction(pool, (client) => transitionTask(client, taskId, "failed"));
    return 1;
  }

  await withTransaction(pool, async (client) => {
    const revision = await client.query<{ id: string }>(
      `SELECT r.id FROM tasks t JOIN task_revisions r ON r.task_id = t.id AND r.revision = t.current_revision WHERE t.id = $1`,
      [taskId],
    );
    const revisionId = revision.rows[0]?.id;
    if (!revisionId) throw new Error("task has no current revision");
    await client.query(
      `INSERT INTO advice_artifacts (id, task_id, task_revision_id, body, sha256, engine)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [newId(), taskId, revisionId, result.stdout, sha256Hex(result.stdout), runEngineLabel(config.engine.provider, config.engine.model)],
    );
    await transitionTask(client, taskId, "reviewing");
  });
  return 0;
}

async function runReview(pool: Pool, taskId: string): Promise<number> {
  const state = await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId]);
  const status = state.rows[0]?.status;
  // Route không có bước advice (direct-cook, bug-fix) đi thẳng preparing -> reviewing.
  if (status === "preparing") {
    await withTransaction(pool, (client) => transitionTask(client, taskId, "reviewing"));
  } else if (status !== "reviewing") {
    console.error(`task is ${status ?? "missing"}, expected preparing or reviewing`);
    return 1;
  }
  const context = await loadTaskContext(pool, taskId);
  if (!context) {
    console.error("task has no current revision");
    return 1;
  }

  // Pass review chạy pi với prompt thuần (không load skill): không có skill nào chuyên cho
  // review gap/dependency trước khi implement. Output được validate bằng reviewOutcome().
  const result = await invokeSkill(skillOptions(), "review", reviewPrompt(context));
  const outcome = reviewOutcome(result.stdout);
  console.log(`review exit=${result.exitCode} log=${result.logPath} findings=${outcome.findings.length} unparsed=${outcome.unparsed}`);

  const blockers = outcome.findings.filter((finding) => finding.severity === "blocker").length;
  await withTransaction(pool, async (client) => {
    const revision = await client.query<{ id: string }>(
      `SELECT r.id FROM tasks t JOIN task_revisions r ON r.task_id = t.id AND r.revision = t.current_revision WHERE t.id = $1`,
      [taskId],
    );
    const revisionId = revision.rows[0]?.id;
    if (!revisionId) throw new Error("task has no current revision");
    for (const finding of outcome.findings) {
      await client.query(
        `INSERT INTO review_findings (id, task_id, task_revision_id, kind, severity, detail)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [newId(), taskId, revisionId, finding.kind, finding.severity, finding.detail],
      );
    }
    await transitionTask(client, taskId, blockers > 0 ? "blocked" : "awaiting_approval");
  });
  return blockers > 0 ? 2 : 0;
}

async function runCookStep(pool: Pool, taskId: string): Promise<number> {
  const engine = runEngineLabel(config.engine.provider, config.engine.model);
  const dispatched = await dispatchRun(pool, taskId, engine);
  if (!dispatched.ok) {
    console.error(`dispatch refused: ${dispatched.reason}`);
    return 1;
  }

  const route = await pool.query<{ route: string | null }>("SELECT route FROM tasks WHERE id = $1", [taskId]);
  if (route.rows[0]?.route === "research-spike") {
    await finalizeWithoutCook(pool, taskId, dispatched.runId);
    console.log(`run ${dispatched.runId} succeeded (research-spike: không cook, artifact advice là kết quả)`);
    return 0;
  }

  const result = await runCook(pool, taskId, dispatched.runId, skillOptions(config.engine.cookSkillPath));
  console.log(`run ${dispatched.runId} ${result.status} exit=${result.exitCode} log=${result.logPath} diff=${result.diffRef ?? "—"}`);
  return result.status === "succeeded" ? 0 : 1;
}

async function printStatus(pool: Pool, taskId?: string): Promise<number> {
  if (!taskId) {
    const rows = await pool.query<{ id: string; title: string; status: string; route: string | null }>(
      "SELECT id, title, status, route FROM tasks ORDER BY created_at DESC LIMIT 50",
    );
    if (rows.rows.length === 0) {
      console.log("no tasks");
      return 0;
    }
    for (const row of rows.rows) {
      console.log(`${row.id}  ${row.status.padEnd(18)} ${(row.route ?? "—").padEnd(18)} ${row.title}`);
    }
    return 0;
  }

  const detail = await pool.query<{ id: string; title: string; status: string; route: string | null; current_revision: number }>(
    "SELECT id, title, status, route, current_revision FROM tasks WHERE id = $1",
    [taskId],
  );
  const task = detail.rows[0];
  if (!task) {
    console.error(`task ${taskId} not found`);
    return 1;
  }
  const approval = await evaluateApproval(pool, taskId);
  const findings = await pool.query<{ severity: string; resolved: boolean; detail: string }>(
    "SELECT severity, resolved, detail FROM review_findings WHERE task_id = $1 ORDER BY created_at",
    [taskId],
  );
  const runs = await pool.query<{ id: string; status: string; exit_code: number | null; log_path: string | null }>(
    "SELECT id, status, exit_code, log_path FROM runs WHERE task_id = $1 ORDER BY created_at",
    [taskId],
  );

  console.log(`task      ${task.id}`);
  console.log(`title     ${task.title}`);
  console.log(`status    ${task.status}`);
  console.log(`route     ${task.route ?? "—"}`);
  console.log(`revision  ${task.current_revision}`);
  console.log(`approval  ${approval.ok ? `valid (${approval.digest.slice(0, 12)}…)` : `INVALID — ${approval.reason}`}`);
  console.log(`findings  ${findings.rows.length}`);
  for (const finding of findings.rows) {
    console.log(`  - [${finding.severity}${finding.resolved ? "/resolved" : ""}] ${finding.detail.split("\n")[0]?.slice(0, 120)}`);
  }
  for (const run of runs.rows) {
    console.log(`run       ${run.id} ${run.status} exit=${run.exit_code ?? "—"} log=${run.log_path ?? "—"}`);
  }
  return 0;
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parse(rest);
  const pool = createPool(config.databaseUrl);

  try {
    switch (command) {
      case "migrate": {
        const applied = await migrate(config.databaseUrl);
        console.log(applied.length > 0 ? `applied: ${applied.join(", ")}` : "nothing to apply");
        return 0;
      }
      case "serve": {
        const reconciled = await reconcileOrphanedRuns(pool, activeRunIds(), config.runStaleMs);
        if (reconciled.length > 0) console.log(`reconciled ${reconciled.length} orphaned run(s)`);
        const timer = setInterval(() => {
          reconcileOrphanedRuns(pool, activeRunIds(), config.runStaleMs).catch((error: unknown) =>
            console.error("reconcile failed", error),
          );
        }, config.pollIntervalMs);
        timer.unref();
        const app = buildServer(pool);
        await app.listen({ host: config.host, port: config.port });
        console.log(`taskdeck listening on http://${config.host}:${config.port}`);
        // Giữ main() sống tới khi nhận signal, để `finally` không đóng pool khi server còn chạy.
        await new Promise<void>((resolve) => {
          process.once("SIGINT", resolve);
          process.once("SIGTERM", resolve);
        });
        clearInterval(timer);
        await app.close();
        return 0;
      }
      case "user": {
        if (positionals[0] !== "create") {
          console.error("usage: taskdeck user create --username <u> --password <p> [--role approver]");
          return 2;
        }
        if (!values.username) {
          console.error("--username is required");
          return 2;
        }
        const existing = await pool.query("SELECT 1 FROM users WHERE username = $1", [values.username]);
        if (existing.rows.length > 0) {
          console.error(`user ${values.username} đã tồn tại`);
          return 1;
        }
        const id = await createUser(pool, values.username, await readPassword(values.password), values.role ?? "approver");
        console.log(`created user ${values.username} (${id})`);
        return 0;
      }
      case "create": {
        if (!values.title) {
          console.error("--title is required");
          return 2;
        }
        const taskId = await createTask(pool, {
          title: values.title,
          description: values.description ?? "",
          targetFiles: values["target-file"] ?? [],
          dependsOn: values["depends-on"] ?? [],
        });
        console.log(taskId);
        return 0;
      }
      case "route": {
        const taskId = positionals[0];
        if (!taskId) {
          console.error("usage: taskdeck route <taskId> [--route <route>]");
          return 2;
        }
        if (values.route) {
          const result = await routeTask(pool, {
            taskId,
            route: values.route as Route,
            decidedBy: "human",
            guardrailFired: null,
            confidence: null,
            answers: { overridden_by: "cli", route: values.route },
            usage: null,
          });
          if (!result.ok) {
            console.error(result.reason);
            return 1;
          }
          console.log(`route ${result.route} (người chọn)`);
          return 0;
        }

        const context = await loadTaskContext(pool, taskId);
        if (!context) {
          console.error("task has no current revision");
          return 1;
        }
        const decision = await decideRoute(
          {
            title: context.title,
            description: context.description,
            targetFiles: context.targetFiles,
            repoName: path.basename(config.repoPath),
          },
          {
            apiKey: config.jev.apiKey,
            endpoint: config.jev.endpoint,
            thresholds: config.thresholds,
            disabled: config.jev.disabled,
          },
        );
        const answers: RouteAnswers | undefined = decision.answers;
        const outcome = decision.outcome;
        const persist = await routeTask(pool, {
          taskId,
          route: outcome.kind === "route" ? outcome.route : null,
          decidedBy: decision.decidedBy,
          guardrailFired: outcome.guardrailFired,
          confidence: answers ? answers.routeConfidence : null,
          answers: answers ?? { escalated: true, reason: outcome.kind === "human" ? outcome.reason : "unknown" },
          usage: decision.usage,
        });
        if (!persist.ok) {
          console.error(persist.reason);
          return 1;
        }
        if (outcome.kind === "human") {
          console.error(`cần người chọn route: ${outcome.reason}`);
          console.error(`chạy: taskdeck route ${taskId} --route <research-spike|bug-fix|direct-cook|advise-then-cook|plan-first>`);
          return 2;
        }
        if (decision.redactions.length > 0) console.log(`đã redact: ${decision.redactions.join(", ")}`);
        console.log(`route ${outcome.route} (${decision.decidedBy}${outcome.note ? `, ${outcome.note}` : ""})`);
        return 0;
      }
      case "advise": {
        const taskId = positionals[0];
        if (!taskId) {
          console.error("usage: taskdeck advise <taskId>");
          return 2;
        }
        return await runAdvise(pool, taskId);
      }
      case "review": {
        const taskId = positionals[0];
        if (!taskId) {
          console.error("usage: taskdeck review <taskId>");
          return 2;
        }
        return await runReview(pool, taskId);
      }
      case "approve": {
        const taskId = positionals[0];
        if (!taskId || !values.as) {
          console.error("usage: taskdeck approve <taskId> --as <username> [--password <p>]");
          return 2;
        }
        const user = await authenticate(pool, values.as, await readPassword(values.password));
        if (!user) {
          console.error("invalid credentials");
          return 1;
        }
        // Cùng một authorization check với Web.
        let claims;
        try {
          claims = requireApprover({ sub: user.id, username: user.username, role: user.role });
        } catch (error) {
          if (error instanceof AuthorizationError) {
            console.error(error.message);
            return 1;
          }
          throw error;
        }
        const result = await grantApproval(pool, taskId, claims.sub);
        if (!result.ok) {
          console.error(result.reason);
          return 1;
        }
        console.log(`approved by ${claims.username} digest=${result.digest.slice(0, 12)}…`);
        return 0;
      }
      case "run": {
        const taskId = positionals[0];
        if (!taskId) {
          console.error("usage: taskdeck run <taskId>");
          return 2;
        }
        return await runCookStep(pool, taskId);
      }
      case "status": {
        return await printStatus(pool, positionals[0]);
      }
      default:
        console.error(
          [
            "usage: taskdeck <command>",
            "  migrate",
            "  serve",
            "  user create --username <u> --password <p> [--role approver]",
            "  create --title <t> [--description <d>] [--target-file <f>]... [--depends-on <taskId>]...",
            "  route <taskId> [--route <route>]",
            "  advise <taskId>",
            "  review <taskId>",
            "  approve <taskId> --as <username> [--password <p>]",
            "  run <taskId>",
            "  status [taskId]",
          ].join("\n"),
        );
        return 2;
    }
  } finally {
    await pool.end();
  }
}

// Lỗi bất ngờ phải in ra dưới dạng thông báo gọn, không phải unhandled rejection dump.
try {
  process.exitCode = await main();
} catch (error) {
  console.error(`taskdeck: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
