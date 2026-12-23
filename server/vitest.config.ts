import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 40000,
    hookTimeout: 30000,
    setupFiles: ['test/setup.ts'],
  },
});
