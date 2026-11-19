import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'packages/mausbot-orca/tests/**/*.test.ts'],
    fileParallelism: false,
  },
});
