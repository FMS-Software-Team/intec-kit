// Cấu hình đọc từ env. Threshold của Jev được truyền tường minh vào hàm thuần,
// không đọc env trong hàm quyết định, để test stub được không cần đổi môi trường.

export interface Thresholds {
  /** Dưới ngưỡng này thì người chọn route. */
  human: number;
  /** Từ ngưỡng này trở lên thì coi là quyết định tự tin (UI không cảnh báo). */
  confident: number;
  /** Ngưỡng cho các tín hiệu boolean (is_research_only, touches_schema_or_contract, ...). */
  signal: number;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number, got ${JSON.stringify(raw)}`);
  return value;
}

function str(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? fallback : raw;
}

export const thresholds: Thresholds = {
  human: num("JEV_HUMAN_THRESHOLD", 0.5),
  confident: num("JEV_CONFIDENT_THRESHOLD", 0.8),
  signal: num("JEV_SIGNAL_THRESHOLD", 0.8),
};

export const config = {
  databaseUrl: str("DATABASE_URL", "postgresql://taskdeck:taskdeck@127.0.0.1:55433/taskdeck"),
  runnerDatabaseUrl: str("TASKDECK_RUNNER_DSN", "postgresql://taskdeck_runner:runner@127.0.0.1:55433/taskdeck"),
  jwtSecret: str("TASKDECK_JWT_SECRET", "taskdeck-dev-secret"),
  host: str("HOST", "127.0.0.1"),
  port: num("PORT", 4310),
  repoPath: str("TASKDECK_REPO", process.cwd()),
  worktreesRoot: str("TASKDECK_WORKTREES", "/home/vif/tuan-vu/intec-worktrees"),
  baseRef: str("TASKDECK_BASE_REF", "HEAD"),
  runTimeoutMs: num("RUN_TIMEOUT_MS", 30 * 60_000),
  runStaleMs: num("RUN_STALE_MS", 45 * 60_000),
  pollIntervalMs: num("POLL_INTERVAL_MS", 5_000),
  jev: {
    disabled: process.env.JEV_DISABLED === "1",
    apiKey: str("TYPESAFE_API_KEY", ""),
    endpoint: str("JEV_ENDPOINT", "https://api.typesafe.ai/v1/decide"),
  },
  engine: {
    provider: str("ENGINE_PROVIDER", "9router"),
    model: str("ENGINE_MODEL", "ocg/deepseek-v4.1-flash"),
    cookSkillPath: str("COOK_SKILL_PATH", `${process.env.HOME ?? ""}/.pi/agent/skills/ak-cook`),
    adviseSkillPath: str("ADVISE_SKILL_PATH", `${process.env.HOME ?? ""}/.pi/agent/skills/ak-advise`),
  },
  thresholds,
} as const;
