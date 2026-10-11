import { defineConfig } from "vitest/config";

// Config riêng của taskdeck. Không để vitest leo lên vitest.config.ts ở root repo
// (root chỉ scope tests/** của CLI sync skills, và phải pass mà không cần Postgres).
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Integration test cần Postgres; chạy bằng `npm run test:integration`.
    exclude: ["**/node_modules/**", "test/integration/**"],
  },
});
