import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC (not esbuild) compiles tests so Nest's decorator metadata (emitDecoratorMetadata) is emitted.
const swcPlugin = () =>
  swc.vite({
    jsc: {
      target: 'es2023',
      parser: { syntax: 'typescript', decorators: true },
      transform: { legacyDecorator: true, decoratorMetadata: true },
    },
  });

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [swcPlugin()],
        test: { name: 'unit', include: ['src/**/*.spec.ts'], environment: 'node', hookTimeout: 30_000 },
      },
      {
        plugins: [swcPlugin()],
        test: { name: 'e2e', include: ['test/**/*.e2e-spec.ts'], environment: 'node', hookTimeout: 30_000 },
      },
      {
        // Web console (ADR 0019): React components and the browser API client, in jsdom.
        oxc: { jsx: { runtime: 'automatic' } },
        test: {
          name: 'console',
          root: 'console',
          include: ['src/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
          testTimeout: 15_000,
        },
      },
      {
        // Opt-in live tests against real services (`pnpm test:live`); not part of `pnpm check`.
        plugins: [swcPlugin()],
        test: {
          name: 'live',
          include: ['src/**/*.live-test.ts'],
          environment: 'node',
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.spec.ts', 'src/**/*.live-test.ts', 'src/main.ts'],
    },
  },
});
