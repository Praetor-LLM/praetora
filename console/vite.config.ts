import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// Console build (ADR 0019). A static SPA that calls the API on the same origin: in development
// Vite proxies /v1 and /health to the local API, so the API needs no CORS configuration.
const API_ORIGIN = process.env['CONSOLE_API_ORIGIN'] ?? 'http://localhost:3000';

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    {
      name: 'core-license',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'LICENSE.txt',
          source: readFileSync(new URL('../LICENSE', import.meta.url), 'utf8'),
        });
      },
    },
  ],
  base: './',
  oxc: { jsx: { runtime: 'automatic' } },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/v1': { target: API_ORIGIN, changeOrigin: false },
      '/health': { target: API_ORIGIN, changeOrigin: false },
    },
  },
  preview: { port: 4173, strictPort: true },
  build: {
    license: { fileName: 'THIRD_PARTY_NOTICES.md' },
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // No inline scripts or styles beyond what Vite emits as files, so a strict CSP works.
    assetsInlineLimit: 0,
    rolldownOptions: {
      onwarn(warning, warn) {
        // react-router marks its modules "use client" for RSC bundlers; irrelevant to a SPA.
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE') return;
        warn(warning);
      },
    },
  },
});
