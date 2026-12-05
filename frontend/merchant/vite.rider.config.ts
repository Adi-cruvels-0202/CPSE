import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The rider app, built as its own app at /rider (backend/src/lib/frontendHost.js
 * serves it beside the customer app at / and the shop app at /merchant). Its
 * page is rider/index.html; its code lives in src/rider and reuses the shop
 * app's components, so it shares this project's dependencies.
 *
 * Standalone (`npm run dev:rider`) it runs on 5176 and proxies /api to 4000.
 */
export default defineConfig({
  root: path.resolve(__dirname, 'rider'),
  base: '/rider/',
  publicDir: path.resolve(__dirname, 'public'),
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, 'dist-rider'),
    emptyOutDir: true,
  },
  server: {
    port: 5176,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://localhost:4000', changeOrigin: true },
    },
  },
});
