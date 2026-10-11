import { describe, expect, it } from "vitest";
import { composeRoute, ROUTES } from "../src/jev.ts";
import type { RouteAnswers } from "../src/jev.ts";
import type { Thresholds } from "../src/config.ts";

const thresholds: Thresholds = { human: 0.5, confident: 0.8, signal: 0.8 };

const base: RouteAnswers = {
  route: "direct-cook",
  routeConfidence: 0.95,
  complexity: 1,
  isBugOrFailure: 0,
  isResearchOnly: 0,
  touchesSchemaOrContract: 0,
  hasUnresolvedDesignQuestion: 0,
  riskLevel: "low",
};

const answers = (patch: Partial<RouteAnswers>): RouteAnswers => ({ ...base, ...patch });

describe("composeRoute", () => {
  it("dùng thẳng route khi không có tín hiệu nào", () => {
    const outcome = composeRoute(answers({}), thresholds);
    expect(outcome).toEqual({ kind: "route", route: "direct-cook", floor: "direct-cook", guardrailFired: null });
  });

  it("không cho một câu trả lời hạ floor: touches_schema_or_contract đẩy lên plan-first", () => {
    const outcome = composeRoute(answers({ route: "direct-cook", touchesSchemaOrContract: 0.9 }), thresholds);
    expect(outcome.kind).toBe("route");
    if (outcome.kind !== "route") return;
    expect(outcome.route).toBe("plan-first");
    expect(outcome.guardrailFired).toBe("floor:signal:touches_schema_or_contract");
  });

  it("risk_level = high cũng đẩy lên plan-first", () => {
    const outcome = composeRoute(answers({ riskLevel: "high" }), thresholds);
    expect(outcome.kind === "route" && outcome.route).toBe("plan-first");
  });

  it("câu hỏi thiết kế chưa giải quyết đẩy lên advise-then-cook, không nhảy thẳng plan-first", () => {
    const outcome = composeRoute(answers({ hasUnresolvedDesignQuestion: 0.9 }), thresholds);
    expect(outcome.kind === "route" && outcome.route).toBe("advise-then-cook");
  });

  it("nhánh ngang được phép khi floor chưa bị nâng", () => {
    const outcome = composeRoute(answers({ isResearchOnly: 0.9, routeConfidence: 0.9 }), thresholds);
    expect(outcome.kind === "route" && outcome.route).toBe("research-spike");
  });

  it("nhánh NGANG không nuốt floor: bug/CI đỏ nhưng chạm schema => người chọn route", () => {
    const outcome = composeRoute(answers({ isBugOrFailure: 0.9, touchesSchemaOrContract: 0.9 }), thresholds);
    expect(outcome.kind).toBe("human");
    if (outcome.kind !== "human") return;
    expect(outcome.floor).toBe("plan-first");
    expect(outcome.guardrailFired).toBe("floor:signal:touches_schema_or_contract");
  });

  it("nhánh NGANG + risk cao => người chọn route", () => {
    const outcome = composeRoute(answers({ isResearchOnly: 0.9, riskLevel: "high" }), thresholds);
    expect(outcome.kind).toBe("human");
  });

  it("confidence dưới ngưỡng human => người chọn route, kể cả nhánh dọc", () => {
    const outcome = composeRoute(answers({ route: "plan-first", routeConfidence: 0.4 }), thresholds);
    expect(outcome.kind).toBe("human");
    if (outcome.kind !== "human") return;
    expect(outcome.guardrailFired).toBe("confidence:low");
  });

  it("confidence trong khoảng [human, confident) vẫn đi tiếp nhưng có cảnh báo", () => {
    const outcome = composeRoute(answers({ route: "advise-then-cook", routeConfidence: 0.6 }), thresholds);
    expect(outcome.kind).toBe("route");
    if (outcome.kind !== "route") return;
    expect(outcome.route).toBe("advise-then-cook");
    expect(outcome.note).toMatch(/tin cậy thấp/);
  });

  it("ngưỡng nằm trong config: cùng input, ngưỡng khác => kết quả khác", () => {
    const strict: Thresholds = { human: 0.5, confident: 0.8, signal: 0.95 };
    const outcome = composeRoute(answers({ touchesSchemaOrContract: 0.9 }), strict);
    expect(outcome.kind === "route" && outcome.route).toBe("direct-cook");
  });

  it("mọi route hợp lệ đều nằm trên thang hoặc là nhánh ngang", () => {
    expect(ROUTES).toHaveLength(5);
  });
});
