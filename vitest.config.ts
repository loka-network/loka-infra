import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { globalSetup: './test/global-pg.ts', include: ['test/**/*.test.ts'], testTimeout: 30_000, hookTimeout: 60_000 },
});
