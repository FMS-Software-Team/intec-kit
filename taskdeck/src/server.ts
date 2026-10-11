import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { AuthorizationError, authenticate, issueToken, requireApprover, verifyToken } from "./auth.ts";
import type { Claims } from "./auth.ts";
import { evaluateApproval, grantApproval } from "./approval.ts";
import { config } from "./config.ts";
import { routeTask, ROUTES } from "./jev.ts";
import type { Route } from "./jev.ts";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

export async function loadTaskDetail(pool: Pool, taskId: string): Promise<unknown | undefined> {
  const task = await pool.query(
    `SELECT t.id, t.title, t.description, t.target_files, t.status, t.route, t.current_revision, t.created_at, t.updated_at,
            r.id AS revision_id, r.revision
       FROM tasks t
       JOIN task_revisions r ON r.task_id = t.id AND r.revision = t.current_revision
      WHERE t.id = $1`,
    [taskId],
  );
  if (task.rows.length === 0) return undefined;

  const [advice, findings, deps, runs, approvals, decisions] = await Promise.all([
    pool.query("SELECT id, body, sha256, engine, created_at FROM advice_artifacts WHERE task_id = $1 ORDER BY created_at", [taskId]),
    pool.query("SELECT id, kind, severity, detail, resolved FROM review_findings WHERE task_id = $1 ORDER BY created_at", [taskId]),
    pool.query("SELECT depends_on_task_id, status FROM task_dependencies WHERE task_id = $1", [taskId]),
    pool.query("SELECT id, status, engine, exit_code, log_path, diff_ref, started_at, finished_at FROM runs WHERE task_id = $1 ORDER BY created_at", [taskId]),
    pool.query("SELECT id, route, digest, approved_by_user_id, created_at, revoked_at FROM approvals WHERE task_id = $1 ORDER BY created_at", [taskId]),
    pool.query("SELECT id, decided_by, confidence, guardrail_fired, answer_json, created_at FROM decisions WHERE task_id = $1 ORDER BY created_at", [taskId]),
  ]);

  const approvalState = await evaluateApproval(pool, taskId);
  return {
    task: task.rows[0],
    advice: advice.rows,
    findings: findings.rows,
    dependencies: deps.rows,
    runs: runs.rows,
    approvals: approvals.rows,
    decisions: decisions.rows,
    approval: approvalState.ok ? { valid: true, digest: approvalState.digest } : { valid: false, reason: approvalState.reason },
  };
}

async function claimsOf(request: FastifyRequest): Promise<Claims | undefined> {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return undefined;
  try {
    return await verifyToken(header.slice("Bearer ".length), config.jwtSecret);
  } catch {
    return undefined;
  }
}

export function buildServer(pool: Pool): FastifyInstance {
  const app = Fastify({ logger: false });

  app.post("/api/auth/login", async (request, reply) => {
    const body = (request.body ?? {}) as { username?: string; password?: string };
    if (!body.username || !body.password) return reply.code(400).send({ error: "username and password are required" });
    const user = await authenticate(pool, body.username, body.password);
    if (!user) return reply.code(401).send({ error: "invalid credentials" });
    return { token: await issueToken(user, config.jwtSecret), username: user.username, role: user.role };
  });

  app.get("/api/tasks", async (request, reply) => {
    if (!(await claimsOf(request))) return reply.code(401).send({ error: "authentication required" });
    const result = await pool.query(
      `SELECT t.id, t.title, t.status, t.route, t.target_files, t.updated_at,
              (SELECT status FROM runs WHERE task_id = t.id ORDER BY created_at DESC LIMIT 1) AS last_run_status
         FROM tasks t ORDER BY t.created_at DESC`,
    );
    return { tasks: result.rows, routes: ROUTES };
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    if (!(await claimsOf(request))) return reply.code(401).send({ error: "authentication required" });
    const detail = await loadTaskDetail(pool, request.params.id);
    if (!detail) return reply.code(404).send({ error: "task not found" });
    return detail;
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/route", async (request, reply) => {
    const claims = await claimsOf(request);
    if (!claims) return reply.code(401).send({ error: "authentication required" });
    const body = (request.body ?? {}) as { route?: string };
    if (!body.route || !(ROUTES as readonly string[]).includes(body.route)) {
      return reply.code(400).send({ error: `route must be one of ${ROUTES.join("|")}` });
    }
    const result = await routeTask(pool, {
      taskId: request.params.id,
      route: body.route as Route,
      decidedBy: "human",
      guardrailFired: null,
      confidence: null,
      answers: { overridden_by: claims.username, route: body.route },
      usage: null,
    });
    if (!result.ok) return reply.code(409).send({ error: result.reason });
    return { ok: true, route: result.route };
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/approve", async (request, reply) => {
    // Cùng một authorization check với CLI.
    let claims: Claims;
    try {
      claims = requireApprover(await claimsOf(request));
    } catch (error) {
      if (error instanceof AuthorizationError) return reply.code(403).send({ error: error.message });
      throw error;
    }
    const result = await grantApproval(pool, request.params.id, claims.sub);
    if (!result.ok) return reply.code(409).send({ error: result.reason });
    return { ok: true, digest: result.digest, approvedBy: claims.username };
  });

  app.get("/", async (_request, reply) => {
    const html = await readFile(path.join(publicDir, "index.html"), "utf8");
    return reply.type("text/html; charset=utf-8").send(html);
  });

  return app;
}
