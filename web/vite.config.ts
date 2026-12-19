import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './' => the build works from any GitHub Pages sub-path (https://<owner>.github.io/<repo>/)
export default defineConfig({
  base: './',
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 900 },
});
