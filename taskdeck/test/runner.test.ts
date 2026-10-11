import { describe, expect, it } from "vitest";
import { buildSkillArgs, buildCookPrompt, childSpawnOptions } from "../src/runner.ts";

const base = { provider: "9router", model: "ocg/deepseek-v4.1-flash" } as const;

describe("childSpawnOptions", () => {
  it('đóng stdin ("ignore") để pi -p không chờ pipe vô hạn', () => {
    const options = childSpawnOptions("/tmp/x");
    expect(options.stdio[0]).toBe("ignore");
    expect(options.detached).toBe(true);
    expect(options.cwd).toBe("/tmp/x");
  });
});

describe("buildSkillArgs", () => {
  it("KHÔNG truyền --skill khi không có skillPath (pass review chạy prompt thuần)", () => {
    const args = buildSkillArgs(base, "taskdeck-x", "prompt");
    expect(args).not.toContain("--skill");
    expect(args.some((arg) => arg === "undefined")).toBe(false);
    expect(args[0]).toBe("-p");
    expect(args.at(-1)).toBe("prompt");
  });

  it("truyền --skill ngay sau -p khi có skillPath", () => {
    const args = buildSkillArgs({ ...base, skillPath: "/home/vif/.pi/agent/skills/ak-cook" }, "taskdeck-x", "prompt");
    expect(args.slice(0, 3)).toEqual(["-p", "--skill", "/home/vif/.pi/agent/skills/ak-cook"]);
  });

  it("luôn khóa hành vi không mong muốn: no-context-files, no-mcp, tên session", () => {
    const args = buildSkillArgs(base, "taskdeck-x", "prompt");
    expect(args).toContain("--no-context-files");
    expect(args).toContain("--no-mcp");
    expect(args[args.indexOf("--name") + 1]).toBe("taskdeck-x");
  });

  it("prompt được truyền nguyên vẹn như một argv duy nhất (không qua shell)", () => {
    const prompt = 'Task: x\n\n--fast\n$(touch /tmp/pwned) `whoami` "quoted"';
    const args = buildSkillArgs(base, "taskdeck-x", prompt);
    expect(args.filter((arg) => arg === prompt)).toHaveLength(1);
  });
});

describe("buildCookPrompt", () => {
  it("gồm target files và advice khi có", () => {
    const prompt = buildCookPrompt({
      title: "Thêm farewell",
      description: "Thêm hàm farewell",
      targetFiles: ["src/greet.js", "test/greet.test.js"],
      advice: "Đổi tên biến cho rõ nghĩa.",
    });
    expect(prompt).toContain("Task: Thêm farewell");
    expect(prompt).toContain("- src/greet.js");
    expect(prompt).toContain("Đổi tên biến cho rõ nghĩa.");
    expect(prompt).toMatch(/--skip-journal/);
  });

  it("không có advice vẫn tạo prompt hợp lệ", () => {
    const prompt = buildCookPrompt({ title: "x", description: "y", targetFiles: [], advice: undefined });
    expect(prompt).toContain("Task: x");
    expect(prompt).not.toContain("Advice");
  });
});
