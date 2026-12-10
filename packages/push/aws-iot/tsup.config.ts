import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/authorizer.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  external: ['@aws-sdk/client-iot-data-plane'],
});
