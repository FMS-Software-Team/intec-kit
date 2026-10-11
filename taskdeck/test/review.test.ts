import { describe, expect, it } from "vitest";
import { parseFindings, reviewOutcome, stripAnsi } from "../src/review.ts";

describe("parseFindings với output thật có ANSI và văn xuối", () => {
  const json = '[{"kind":"gap","severity":"info","detail":"thiếu test"}]';

  it("bỏ qua escape ANSI bọc quanh JSON", () => {
    expect(parseFindings(`\u001b[32m${json}\u001b[39m`)).toHaveLength(1);
  });

  it("bỏ qua dòng cảnh báo của pi có chứa escape ANSI trước JSON", () => {
    const raw = [
      '\u001b[33mWarning: Extension package "x": must be declared with a "*" range.\u001b[39m',
      json,
    ].join("\n");
    const findings = parseFindings(raw);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe("gap");
  });

  it("bỏ qua dấu [ trong văn xuối trước khối JSON", () => {
    expect(parseFindings(`Ghi chú [quan trọng] về task:\n${json}`)).toHaveLength(1);
  });

  it("bỏ qua code fence và tiêu đề", () => {
    expect(parseFindings(`## Findings\n\n\`\`\`json\n${json}\n\`\`\`\n`)).toHaveLength(1);
  });

  it("output thật từ E2E (nhiều item, ANSI ở đầu) parse được", () => {
    const raw = [
      "\u001b[33mWarning: Extension package must be declared with a \"*\" range.\u001b[39m",
      "[",
      '  {"kind":"gap","severity":"info","detail":"test imports only { greet }; phải mở rộng named import."},',
      '  {"kind":"risk","severity":"info","detail":"package.json không có dependencies."}',
      "]",
    ].join("\n");
    const outcome = reviewOutcome(raw);
    expect(outcome.unparsed).toBe(false);
    expect(outcome.findings).toHaveLength(2);
  });
});

describe("stripAnsi", () => {
  it("loại bỏ mã màu", () => {
    expect(stripAnsi("\u001b[33mwarn\u001b[39m")).toBe("warn");
  });

  it("không đụng tới `[` hợp lệ trong nội dung", () => {
    expect(stripAnsi("mảng [1, 2]")).toBe("mảng [1, 2]");
  });
});

describe("parseFindings", () => {
  it("bóc JSON array ra khỏi văn bản có bao quanh", () => {
    const text = [
      "Đây là kết quả review:",
      "```json",
      '[{"kind":"gap","severity":"blocker","detail":"thiếu test cho đường lỗi"}]',
      "```",
      "Hết.",
    ].join("\n");
    expect(parseFindings(text)).toEqual([{ kind: "gap", severity: "blocker", detail: "thiếu test cho đường lỗi" }]);
  });

  it("nhận alias message/description cho detail", () => {
    const text = '[{"kind":"risk","severity":"warn","message":"rủi ro A"}]';
    expect(parseFindings(text)).toEqual([{ kind: "risk", severity: "warn", detail: "rủi ro A" }]);
  });

  it("bỏ item sai kind hoặc severity", () => {
    const text = '[{"kind":"other","severity":"warn","detail":"x"},{"kind":"gap","severity":"fatal","detail":"y"}]';
    expect(parseFindings(text)).toEqual([]);
  });

  it("bỏ item thiếu detail hoặc detail rỗng", () => {
    const text = '[{"kind":"gap","severity":"warn"},{"kind":"gap","severity":"warn","detail":"   "}]';
    expect(parseFindings(text)).toEqual([]);
  });

  it("không nhận object đơn lẻ", () => {
    expect(parseFindings('{"kind":"gap","severity":"warn","detail":"x"}')).toEqual([]);
  });

  it("trả rỗng khi JSON hỏng", () => {
    expect(parseFindings('[{"kind":"gap",')).toEqual([]);
  });

  it("cắt detail quá dài", () => {
    const long = "x".repeat(5_000);
    const parsed = parseFindings(`[{"kind":"gap","severity":"warn","detail":"${long}"}]`);
    expect(parsed[0]?.detail.length).toBe(2_000);
  });

  it("giới hạn số finding", () => {
    const many = Array.from({ length: 80 }, (_, index) => ({ kind: "gap", severity: "warn", detail: `f${index}` }));
    expect(parseFindings(JSON.stringify(many))).toHaveLength(50);
  });
});

describe("reviewOutcome", () => {
  it("đánh dấu unparsed và giữ output thô khi không đọc được", () => {
    const outcome = reviewOutcome("model trả lời bằng văn xuôi, không có JSON");
    expect(outcome.unparsed).toBe(true);
    expect(outcome.findings).toHaveLength(1);
    expect(outcome.findings[0]?.severity).toBe("warn");
    expect(outcome.findings[0]?.detail).toMatch(/model trả lời bằng văn xuôi/);
  });

  it("output rỗng vẫn tạo 1 warn (không im lặng bỏ qua)", () => {
    const outcome = reviewOutcome("   ");
    expect(outcome.findings).toHaveLength(1);
    expect(outcome.findings[0]?.detail).toMatch(/không sinh output/);
  });

  it("parse được thì không tạo warn thừa", () => {
    const outcome = reviewOutcome('[{"kind":"gap","severity":"info","detail":"ok"}]');
    expect(outcome.unparsed).toBe(false);
    expect(outcome.findings).toHaveLength(1);
  });
});
