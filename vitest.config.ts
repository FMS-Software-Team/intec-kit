import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'packages/orca-mailbox/tests/**/*.test.ts'],
    fileParallelism: false,
  },
});
