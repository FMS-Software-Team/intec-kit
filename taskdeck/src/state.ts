// State machine. Mọi thay đổi tasks.status phải đi qua transitionTask().
import type { PoolClient } from "pg";
import type { Queryable } from "./db.ts";

export const STATES = [
  "created",
  "routing",
  "preparing",
  "reviewing",
  "awaiting_approval",
  "approved",
  "running",
  "succeeded",
  "failed",
  "blocked",
  "cancelled",
] as const;

export type State = (typeof STATES)[number];

export const TERMINAL_STATES: readonly State[] = ["succeeded", "failed", "cancelled"];

const TRANSITIONS: Record<State, readonly State[]> = {
  created: ["routing", "cancelled"],
  routing: ["preparing", "blocked", "cancelled"],
  preparing: ["reviewing", "blocked", "failed", "cancelled"],
  reviewing: ["awaiting_approval", "blocked", "failed", "cancelled"],
  awaiting_approval: ["approved", "reviewing", "blocked", "cancelled"],
  approved: ["running", "reviewing", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  blocked: ["reviewing", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export class StateTransitionError extends Error {
  readonly from: State;
  readonly to: State;

  constructor(from: State, to: State) {
    super(`illegal task transition ${from} -> ${to}`);
    this.name = "StateTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: State, to: State): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: State, to: State): void {
  if (!canTransition(from, to)) throw new StateTransitionError(from, to);
}

/**
 * Đọc status hiện tại trong cùng transaction (FOR UPDATE), kiểm tra transition hợp lệ, ghi status mới.
 * Khi task đạt succeeded, tự set satisfied cho mọi dependency trỏ tới nó.
 */
export async function transitionTask(client: PoolClient, taskId: string, to: State): Promise<State> {
  const locked = await client.query<{ status: State }>("SELECT status FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
  const current = locked.rows[0];
  if (!current) throw new Error(`task ${taskId} not found`);
  assertTransition(current.status, to);
  await client.query("UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1", [taskId, to]);
  if (to === "succeeded") {
    await client.query(
      "UPDATE task_dependencies SET status = 'satisfied' WHERE depends_on_task_id = $1 AND status = 'pending'",
      [taskId],
    );
  }
  return to;
}

export async function readState(client: Queryable, taskId: string): Promise<State | undefined> {
  const result = await client.query<{ status: State }>("SELECT status FROM tasks WHERE id = $1", [taskId]);
  return result.rows[0]?.status;
}
