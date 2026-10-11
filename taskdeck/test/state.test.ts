import { describe, expect, it } from "vitest";
import { assertTransition, canTransition, StateTransitionError, TERMINAL_STATES } from "../src/state.ts";

describe("state machine", () => {
  it("đi đúng đường hạnh phúc", () => {
    const path = [
      ["created", "routing"],
      ["routing", "preparing"],
      ["preparing", "reviewing"],
      ["reviewing", "awaiting_approval"],
      ["awaiting_approval", "approved"],
      ["approved", "running"],
      ["running", "succeeded"],
    ] as const;
    for (const [from, to] of path) expect(canTransition(from, to)).toBe(true);
  });

  it("chặn nhảy cóc tới approved", () => {
    expect(canTransition("created", "approved")).toBe(false);
    expect(canTransition("reviewing", "approved")).toBe(false);
    expect(canTransition("created", "running")).toBe(false);
  });

  it("chặn chạy khi chưa approve", () => {
    expect(canTransition("awaiting_approval", "running")).toBe(false);
    expect(canTransition("preparing", "running")).toBe(false);
  });

  it("terminal state không đi đâu nữa", () => {
    for (const state of TERMINAL_STATES) {
      expect(canTransition(state, "running")).toBe(false);
      expect(canTransition(state, "cancelled")).toBe(false);
    }
  });

  it("blocked quay lại được reviewing", () => {
    expect(canTransition("blocked", "reviewing")).toBe(true);
    expect(canTransition("blocked", "running")).toBe(false);
  });

  it("approve lại từ approved là bất hợp lệ (phải qua reviewing)", () => {
    expect(canTransition("approved", "approved")).toBe(false);
    expect(canTransition("approved", "reviewing")).toBe(true);
  });

  it("assertTransition ném lỗi có thông tin from/to", () => {
    try {
      assertTransition("created", "approved");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(StateTransitionError);
      expect((error as StateTransitionError).from).toBe("created");
      expect((error as StateTransitionError).to).toBe("approved");
      expect((error as Error).message).toMatch(/illegal task transition created -> approved/);
    }
  });
});
