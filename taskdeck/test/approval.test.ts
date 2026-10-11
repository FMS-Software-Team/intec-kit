import { describe, expect, it } from "vitest";
import { sha256Hex, stableJson } from "../src/approval.ts";

describe("stableJson", () => {
  it("không phụ thuộc thứ tự key", () => {
    expect(stableJson({ b: 1, a: 2 })).toBe(stableJson({ a: 2, b: 1 }));
  });

  it("có phụ thuộc thứ tự mảng", () => {
    expect(stableJson([1, 2])).not.toBe(stableJson([2, 1]));
  });

  it("serialize được giá trị lồng nhau", () => {
    expect(stableJson({ a: [1, { c: true, b: null }] })).toBe('{"a":[1,{"b":null,"c":true}]}');
  });

  it("từ chối number không hữu hạn", () => {
    expect(() => stableJson({ a: Number.NaN })).toThrow(/finite/);
    expect(() => stableJson({ a: Number.POSITIVE_INFINITY })).toThrow(/finite/);
  });

  it("từ chối giá trị không phải JSON", () => {
    expect(() => stableJson({ a: undefined })).toThrow(/JSON values/);
    expect(() => stableJson({ a: () => 1 })).toThrow(/JSON values/);
    expect(() => stableJson({ a: 10n })).toThrow(/JSON values/);
  });

  it("từ chối object không phải plain object", () => {
    expect(() => stableJson({ a: new Date() })).toThrow(/plain objects/);
    expect(() => stableJson({ a: new Map() })).toThrow(/plain objects/);
  });

  it("từ chối cấu trúc vòng", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(() => stableJson(cyclic)).toThrow(/cyclic/);
  });

  it("cho phép cùng object xuất hiện hai lần (không phải vòng)", () => {
    const shared = { x: 1 };
    expect(() => stableJson({ a: shared, b: shared })).not.toThrow();
  });
});

describe("sha256Hex", () => {
  it("ổn định", () => {
    expect(sha256Hex("abc")).toBe(sha256Hex("abc"));
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("đổi khi input đổi", () => {
    expect(sha256Hex("abc")).not.toBe(sha256Hex("abd"));
  });
});
