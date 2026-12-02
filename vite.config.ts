import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Root by default (dev and local builds). Production builds behind a prefix set PUBLIC_BASE_PATH=/ocupacional/.
const raw = (process.env.PUBLIC_BASE_PATH ?? '/').trim();
if (!/^\/([A-Za-z0-9._-]+\/)*$/.test(raw.replace(/\/?$/, '/')))
  throw new Error('PUBLIC_BASE_PATH debe ser una ruta como /ocupacional/');
const base = raw.replace(/\/?$/, '/');
export default defineConfig({
  base,
  plugins: [react()],
  server: { host: '127.0.0.1' },
  build: { outDir: process.env.BUILD_OUT_DIR || 'dist' },
});
