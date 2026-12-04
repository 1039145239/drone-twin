import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

/**
 * Keep browser importmap resolution for `three` and `three/addons/*` intact
 * in both `vite` dev server and `vite build`.
 */
function externalImportmapThree() {
  return {
    name: 'external-importmap-three',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'three' || source.startsWith('three/')) {
        return { id: source, external: true };
      }
      return null;
    },
  };
}

export default defineConfig({
  publicDir: 'public',
  plugins: [externalImportmapThree(), react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:5180', changeOrigin: true },
      '/data': { target: 'http://127.0.0.1:5180', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        miniapp: resolve(import.meta.dirname, 'miniapp.html'),
        debug: resolve(import.meta.dirname, 'debug.html'),
      },
    },
  },
});
