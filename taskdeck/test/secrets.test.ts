import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/jev.ts";
import { childEnvironment } from "../src/runner.ts";

describe("redactSecrets", () => {
  it("che OpenAI key", () => {
    const result = redactSecrets("key = sk-abcdefghijklmnopqrstuvwx");
    expect(result.text).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(result.text).toContain("[REDACTED:openai-key]");
    expect(result.redactions).toContain("openai-key");
  });

  it("che GitHub token và PAT", () => {
    expect(redactSecrets("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789").redactions).toContain("github-token");
    expect(redactSecrets("github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345").redactions).toContain("github-pat");
  });

  it("che Bearer token", () => {
    const result = redactSecrets("Authorization: Bearer abcdefghijklmnop.qrstuvwx");
    expect(result.text).not.toContain("abcdefghijklmnop");
    expect(result.redactions).toContain("bearer");
  });

  it("che DSN có mật khẩu", () => {
    const result = redactSecrets("postgresql://taskdeck:sup3rs3cret@127.0.0.1:55433/taskdeck");
    expect(result.text).not.toContain("sup3rs3cret");
    expect(result.redactions).toContain("dsn");
  });

  it("che PEM private key", () => {
    const pem = ["-----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA", "-----END RSA PRIVATE KEY-----"].join("\n");
    const result = redactSecrets(pem);
    expect(result.text).not.toContain("MIIEowIBAAKCAQEA");
    expect(result.redactions).toContain("pem");
  });

  it("che gán nhãn kiểu password=/token=", () => {
    expect(redactSecrets("DB_PASSWORD=hunter2").redactions).toContain("assignment");
    expect(redactSecrets("api_key: 1234567890").redactions).toContain("assignment");
  });

  it("không đổi văn bản sạch", () => {
    const clean = "Thêm nút export CSV vào trang quản lý đơn hàng.";
    const result = redactSecrets(clean);
    expect(result.text).toBe(clean);
    expect(result.redactions).toEqual([]);
  });
});

describe("childEnvironment", () => {
  it("KHÔNG truyền secret hay session của tiến trình cha xuống tiến trình cook", () => {
    const env = childEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/vif",
      TASKDECK_JWT_SECRET: "jwt-secret",
      TASKDECK_RUNNER_DSN: "postgresql://taskdeck_runner:runner@127.0.0.1:55433/taskdeck",
      DATABASE_URL: "postgresql://taskdeck:taskdeck@127.0.0.1:55433/taskdeck",
      TYPESAFE_API_KEY: "jev-key",
      PI_MODEL: "ocg/deepseek-v4.1-flash",
      PI_SESSION_FILE: "/home/vif/.pi/agent/sessions/x.jsonl",
      AWS_SECRET_ACCESS_KEY: "aws",
      OPENAI_API_KEY: "sk-parent",
    });

    expect(env["PATH"]).toBe("/usr/bin");
    expect(env["HOME"]).toBe("/home/vif");
    for (const leaked of [
      "TASKDECK_JWT_SECRET",
      "TASKDECK_RUNNER_DSN",
      "DATABASE_URL",
      "TYPESAFE_API_KEY",
      "PI_MODEL",
      "PI_SESSION_FILE",
      "AWS_SECRET_ACCESS_KEY",
      "OPENAI_API_KEY",
    ]) {
      expect(env[leaked]).toBeUndefined();
    }
  });

  it("KHÔNG bật FORCE_COLOR: mã ANSI trong log từng làm hỏng parser review", () => {
    const env = childEnvironment({ PATH: "/usr/bin" });
    expect(env["FORCE_COLOR"]).toBeUndefined();
    expect(Object.keys(env).sort()).toEqual(["PATH"]);
  });
});
