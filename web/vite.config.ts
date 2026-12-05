import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const builtWebDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'web');

/**
 * `sw.js` lives in `public/`, so Vite copies it verbatim. The cache name must change on
 * every build, otherwise a browser keeps the previous precache until the file changes.
 */
function stampServiceWorker(): Plugin {
  return {
    name: 'intec-sw-version',
    apply: 'build',
    closeBundle() {
      const file = path.join(builtWebDir, 'sw.js');
      if (!fs.existsSync(file)) return;
      const version = process.env.INTEC_SW_VERSION ?? Date.now().toString(36);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').split('__INTEC_SW_VERSION__').join(version));
    },
  };
}

// The dashboard is served by `intec web` from dist/web, so assets stay relative to '/'.
export default defineConfig({
  plugins: [react(), tailwindcss(), stampServiceWorker()],
  base: '/',
  build: {
    // The server is compiled by tsc into dist/dashboard, so emptying dist/web here only
    // removes the previous frontend bundle. Never point this at dist/ or it deletes the CLI.
    outDir: '../dist/web',
    emptyOutDir: true,
    sourcemap: false,
  },
});
