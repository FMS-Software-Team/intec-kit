// Acceptance evidence cho slice dọc. Cần Postgres: `npm run test:integration`.
// Mỗi test tương ứng một dòng trong docs/TASKDECK_SPEC.md §11.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuthorizationError, authenticate, createUser, requireApprover } from "../../src/auth.ts";
import { evaluateApproval, grantApproval } from "../../src/approval.ts";
import { config } from "../../src/config.ts";
import { createPool, withTransaction } from "../../src/db.ts";
import { dispatchRun, reconcileOrphanedRuns, runEngineLabel } from "../../src/dispatch.ts";
import { routeTask } from "../../src/jev.ts";
import { StateTransitionError, transitionTask } from "../../src/state.ts";
import { addReviewFinding, addRevision, createTask, resolveFinding, setDependencyStatus, setRoute } from "../../src/tasks.ts";

const pool = createPool(config.databaseUrl);
const secondConnection = createPool(config.databaseUrl);
const runnerPool = createPool(config.runnerDatabaseUrl);
const engine = runEngineLabel(config.engine.provider, config.engine.model);

let approverId = "";

async function driveToAwaitingApproval(taskId: string, route = "direct-cook"): Promise<void> {
  const routed = await routeTask(pool, {
    taskId,
    route: route as never,
    decidedBy: "human",
    guardrailFired: null,
    confidence: null,
    answers: { test: true },
    usage: null,
  });
  expect(routed.ok).toBe(true);
  await withTransaction(pool, (client) => transitionTask(client, taskId, "reviewing"));
  await withTransaction(pool, (client) => transitionTask(client, taskId, "awaiting_approval"));
}

async function approvedTask(): Promise<string> {
  const taskId = await createTask(pool, { title: "task dùng chung cho test" });
  await driveToAwaitingApproval(taskId);
  const approval = await grantApproval(pool, taskId, approverId);
  expect(approval.ok).toBe(true);
  return taskId;
}

beforeAll(async () => {
  await pool.query(
    "TRUNCATE approvals, decisions, runs, review_findings, advice_artifacts, task_dependencies, task_revisions, tasks, users CASCADE",
  );
  approverId = await createUser(pool, "approver", "pw-approver", "approver");
  await createUser(pool, "viewer", "pw-viewer", "viewer");
});

afterAll(async () => {
  await pool.end();
  await secondConnection.end();
  await runnerPool.end();
});

describe("1. Create — Postgres là nguồn sự thật", () => {
  it("task tiếng Việt đọc lại được theo ID qua connection mới", async () => {
    const taskId = await createTask(pool, {
      title: "Thêm nút export CSV vào trang quản lý đơn hàng",
      description: "Người dùng cần tải danh sách đơn hàng đã lọc ra CSV.",
      targetFiles: ["src/orders/export.ts"],
    });

    const reread = await secondConnection.query<{ title: string; status: string; target_files: string[] }>(
      "SELECT title, status, target_files FROM tasks WHERE id = $1",
      [taskId],
    );
    expect(reread.rows[0]?.title).toBe("Thêm nút export CSV vào trang quản lý đơn hàng");
    expect(reread.rows[0]?.status).toBe("routing");
    expect(reread.rows[0]?.target_files).toEqual(["src/orders/export.ts"]);
  });
});

describe("2. State machine enforce ở tầng dữ liệu", () => {
  it("không nhảy cóc từ routing sang approved", async () => {
    const taskId = await createTask(pool, { title: "task để test transition" });
    await expect(withTransaction(pool, (client) => transitionTask(client, taskId, "approved"))).rejects.toBeInstanceOf(
      StateTransitionError,
    );
  });

  it("không chạy khi chưa approve", async () => {
    const taskId = await createTask(pool, { title: "task chưa approve" });
    await expect(withTransaction(pool, (client) => transitionTask(client, taskId, "running"))).rejects.toBeInstanceOf(
      StateTransitionError,
    );
  });
});

describe("4. Review — blocker chặn approve", () => {
  it("còn blocker chưa resolved thì grantApproval bị từ chối", async () => {
    const taskId = await createTask(pool, { title: "task có blocker" });
    await driveToAwaitingApproval(taskId);
    const findingId = await withTransaction(pool, (client) =>
      addReviewFinding(client, taskId, { kind: "gap", severity: "blocker", detail: "thiếu test cho đường lỗi" }),
    );

    const refused = await grantApproval(pool, taskId, approverId);
    expect(refused).toEqual({ ok: false, reason: expect.stringMatching(/blocker/i) });

    await resolveFinding(pool, findingId);
    const granted = await grantApproval(pool, taskId, approverId);
    expect(granted.ok).toBe(true);
  });
});

describe("5. Approve — binding theo revision + route", () => {
  it("revision mới sau approval làm approval vô hiệu", async () => {
    const taskId = await approvedTask();
    expect((await evaluateApproval(pool, taskId)).ok).toBe(true);

    const revision = await addRevision(pool, taskId, { title: "task dùng chung cho test", description: "đổi phạm vi" });
    expect(revision).toBe(2);

    const evaluation = await evaluateApproval(pool, taskId);
    expect(evaluation.ok).toBe(false);
    if (evaluation.ok) return;
    expect(evaluation.reason).toMatch(/older revision/i);
  });

  it("đổi route sau approval làm approval vô hiệu", async () => {
    const taskId = await approvedTask();
    await setRoute(pool, taskId, "plan-first");
    const evaluation = await evaluateApproval(pool, taskId);
    expect(evaluation.ok).toBe(false);
    if (evaluation.ok) return;
    expect(evaluation.reason).toMatch(/approval targets route direct-cook, current route is plan-first/i);
  });

  it("đổi nội dung revision (không đổi id) làm approval vô hiệu", async () => {
    const taskId = await approvedTask();
    await pool.query("UPDATE task_revisions SET title = 'tiêu đề đã bị sửa' WHERE task_id = $1 AND revision = 1", [taskId]);
    const evaluation = await evaluateApproval(pool, taskId);
    expect(evaluation.ok).toBe(false);
    if (evaluation.ok) return;
    expect(evaluation.reason).toMatch(/stale/i);
  });
});

describe("5b. Cook không tự approve được", () => {
  it("không có claim thì bị từ chối; role không phải approver cũng bị từ chối", async () => {
    expect(() => requireApprover(undefined)).toThrow(AuthorizationError);
    const viewer = await authenticate(pool, "viewer", "pw-viewer");
    expect(viewer).toBeDefined();
    expect(() => requireApprover({ sub: viewer!.id, username: viewer!.username, role: viewer!.role })).toThrow(
      AuthorizationError,
    );
    const approver = await authenticate(pool, "approver", "pw-approver");
    expect(() => requireApprover({ sub: approver!.id, username: approver!.username, role: approver!.role })).not.toThrow();
  });

  it("credential của runner KHÔNG ghi được vào approvals", async () => {
    const taskId = await createTask(pool, { title: "task để test quyền của runner" });
    const revision = await pool.query<{ id: string }>("SELECT id FROM task_revisions WHERE task_id = $1", [taskId]);

    await expect(
      runnerPool.query(
        `INSERT INTO approvals (id, task_id, task_revision_id, route, digest, approved_by_user_id)
         VALUES ('forged', $1, $2, 'direct-cook', 'digest', $3)`,
        [taskId, revision.rows[0]?.id, approverId],
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it("credential của runner KHÔNG đổi được tasks.status", async () => {
    const taskId = await createTask(pool, { title: "task để test update status" });
    await expect(runnerPool.query("UPDATE tasks SET status = 'approved' WHERE id = $1", [taskId])).rejects.toThrow(
      /permission denied/i,
    );
  });

  it("credential của runner vẫn đọc được dữ liệu cần cho việc chạy", async () => {
    const taskId = await createTask(pool, { title: "task để test quyền đọc" });
    const read = await runnerPool.query("SELECT id FROM task_revisions WHERE task_id = $1", [taskId]);
    expect(read.rows).toHaveLength(1);
  });
});

describe("6/8. Dispatch — đúng một run, và không rerun mù", () => {
  it("từ chối khi task chưa approve", async () => {
    const taskId = await createTask(pool, { title: "task chưa approve để dispatch" });
    await driveToAwaitingApproval(taskId);
    const result = await dispatchRun(pool, taskId, engine);
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/no approval recorded/i) });
  });

  it("dispatch đồng thời chỉ tạo đúng một run", async () => {
    const taskId = await approvedTask();
    const [first, second] = await Promise.all([
      dispatchRun(pool, taskId, engine),
      dispatchRun(secondConnection, taskId, engine),
    ]);

    const succeeded = [first, second].filter((result) => result.ok);
    expect(succeeded).toHaveLength(1);
    const refused = [first, second].find((result) => !result.ok);
    expect(refused).toEqual({ ok: false, reason: expect.stringMatching(/already active/i) });

    const active = await pool.query("SELECT count(*)::int AS n FROM runs WHERE task_id = $1 AND status IN ('claimed','running')", [
      taskId,
    ]);
    expect(active.rows[0]?.n).toBe(1);
  });

  it("dependency chưa thoả thì dispatch từ chối, và cho chạy sau khi thoả", async () => {
    const blockerTask = await createTask(pool, { title: "task phụ thuộc" });
    const dependent = await createTask(pool, { title: "task bị phụ thuộc", dependsOn: [blockerTask] });
    await driveToAwaitingApproval(dependent);
    // approve trong lúc dependency đã thoả tạm thời, rồi đưa về pending để chứng minh
    // check ở tầng dispatch thật sự chạy (không chỉ ở tầng approve).
    await setDependencyStatus(pool, dependent, blockerTask, "satisfied");
    const approval = await grantApproval(pool, dependent, approverId);
    expect(approval.ok).toBe(true);
    await setDependencyStatus(pool, dependent, blockerTask, "pending");

    const refused = await dispatchRun(pool, dependent, engine);
    expect(refused).toEqual({ ok: false, reason: expect.stringMatching(/dependency/i) });

    await setDependencyStatus(pool, dependent, blockerTask, "waived");
    const allowed = await dispatchRun(pool, dependent, engine);
    expect(allowed.ok).toBe(true);
  });

  it("reconcile đánh dấu run mồ côi là failed và KHÔNG rerun", async () => {
    const taskId = await approvedTask();
    const dispatched = await dispatchRun(pool, taskId, engine);
    expect(dispatched.ok).toBe(true);
    if (!dispatched.ok) return;

    const reconciled = await reconcileOrphanedRuns(pool, new Set(), 0);
    expect(reconciled).toContain(dispatched.runId);

    const run = await pool.query<{ status: string }>("SELECT status FROM runs WHERE id = $1", [dispatched.runId]);
    expect(run.rows[0]?.status).toBe("failed");
    const task = await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId]);
    expect(task.rows[0]?.status).toBe("failed");

    const again = await dispatchRun(pool, taskId, engine);
    expect(again.ok).toBe(false);
  });

  it("reconcile bỏ qua run đang giữ bởi process hiện tại", async () => {
    const taskId = await approvedTask();
    const dispatched = await dispatchRun(pool, taskId, engine);
    expect(dispatched.ok).toBe(true);
    if (!dispatched.ok) return;

    const reconciled = await reconcileOrphanedRuns(pool, new Set([dispatched.runId]), 0);
    expect(reconciled).not.toContain(dispatched.runId);
    const run = await pool.query<{ status: string }>("SELECT status FROM runs WHERE id = $1", [dispatched.runId]);
    expect(run.rows[0]?.status).toBe("running");
  });
});
