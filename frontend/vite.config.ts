import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxies API + public endpoints to the FastAPI backend on :8000.
// In production the built SPA is served behind the same origin / reverse proxy,
// or VITE_API_URL points at the API directly.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8000', changeOrigin: true },
      '/unsubscribe': { target: 'http://localhost:8000', changeOrigin: true },
      '/webhooks': { target: 'http://localhost:8000', changeOrigin: true },
      '/track': { target: 'http://localhost:8000', changeOrigin: true },
    },
  },
  preview: { port: 4173 },
});
