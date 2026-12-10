import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Broker round trips need a live broker: `pnpm test:broker`.
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.broker.test.ts'],
  },
});
