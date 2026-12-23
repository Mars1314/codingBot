import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    css: false,
    setupFiles: ['test/setup.ts'],
  },
});
