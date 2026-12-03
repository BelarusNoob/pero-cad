import { defineConfig } from 'vite';
import { pwaShellPlugin } from './pwa/build-shell.mjs';

export default defineConfig({
  plugins: [pwaShellPlugin()],
  server: {
    proxy: {
      '/api': { target: process.env.PERO_API_ORIGIN || 'http://127.0.0.1:8787', changeOrigin: false },
    },
  },
  build: { target: 'es2022' },
});
