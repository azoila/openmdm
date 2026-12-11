import { defineConfig } from 'vitest/config';

// Oracles (@tanstack/oracles): tests/**/*.oracle.ts. `pnpm test:oracles` runs
// them through the gap check, which also reports what they leave unjudged.
export default defineConfig({
  test: {
    include: ['tests/**/*.oracle.ts'],
    testTimeout: 300_000,
  },
});
