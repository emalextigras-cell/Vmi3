import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { defineConfig, type Plugin } from 'vitest/config';
import react from '@vitejs/plugin-react';

/**
 * Génère dist/sw.js depuis public/sw.js avec un nom de cache dérivé de
 * la version et de l'empreinte du bundle : chaque build qui change le
 * code invalide l'ancien cache, sans bump manuel (audit 13/12/2026).
 */
function serviceWorkerPlugin(): Plugin {
  return {
    name: 'vmi3-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const hash = createHash('sha256');
      for (const [name, item] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        hash.update(name);
        hash.update(item.type === 'chunk' ? item.code : String(item.source));
      }
      const version = process.env.npm_package_version ?? 'dev';
      const cacheName = `vmi3-cache-${version}-${hash.digest('hex').slice(0, 8)}`;
      const template = readFileSync(new URL('./public/sw.js', import.meta.url), 'utf8');
      this.emitFile({
        type: 'asset', fileName: 'sw.js',
        source: template.replace('__CACHE_NAME__', cacheName),
      });
    },
  };
}

// Base relative : fonctionne en local et sous https://<user>.github.io/Vmi3/
export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? 'dev') },
  plugins: [react(), serviceWorkerPlugin()],
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
});
