import { defineConfig } from "vitest/config";

// Integration test cần Postgres thật (docker compose up -d). Chạy riêng để `npm test`
// không phụ thuộc database.
export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
