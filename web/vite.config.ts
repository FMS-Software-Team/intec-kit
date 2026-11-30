import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The dashboard is served by `intec web` from dist/web, so assets stay relative to '/'.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: '/',
  build: {
    // The server is compiled by tsc into dist/dashboard, so emptying dist/web here only
    // removes the previous frontend bundle. Never point this at dist/ or it deletes the CLI.
    outDir: '../dist/web',
    emptyOutDir: true,
    sourcemap: false,
  },
});