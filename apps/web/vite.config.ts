import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    proxy: {
      '/api': { target: process.env.PERO_API_ORIGIN || 'http://127.0.0.1:8787', changeOrigin: false },
    },
  },
  build: { target: 'es2022' },
});
