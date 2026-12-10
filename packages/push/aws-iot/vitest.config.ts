import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Round trips through the AWS emulator need it running: `pnpm test:emulator`.
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.emulator.test.ts'],
  },
});
