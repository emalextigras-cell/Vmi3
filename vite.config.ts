import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { defineConfig, type Plugin } from 'vitest/config';
import react from '@vitejs/plugin-react';

/**
 * Génère dist/sw.js depuis public/sw.js avec un nom de cache dérivé de
 * la version et de l'empreinte du bundle : chaque build qui change le
 * code invalide l'ancien cache, sans bump manuel (audit 13/12/2026).
 *
 * Injecte aussi la liste des assets buildés (JS/CSS hashés, chunks
 * paresseux) à précacher : sans elle, le SW ne précachait que l'index
 * et la page restait blanche hors ligne (audit 13/12/2026). Vérifier
 * après build : `node scripts/verify-sw.mjs`.
 */
function serviceWorkerPlugin(): Plugin {
  return {
    name: 'vmi3-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const precacheAssets = Object.keys(bundle)
        .filter((name) => name !== 'sw.js' && name !== 'index.html'
          && !name.endsWith('.map'))
        .sort()
        .map((name) => `./${name}`);
      const template = readFileSync(new URL('./public/sw.js', import.meta.url), 'utf8');
      if (!template.includes('__CACHE_NAME__')
        || !template.includes('__PRECACHE_ASSETS__')) {
        throw new Error('public/sw.js : placeholder __CACHE_NAME__ ou '
          + '__PRECACHE_ASSETS__ absent, précache hors ligne impossible.');
      }
      const hash = createHash('sha256');
      for (const [name, item] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        hash.update(name);
        hash.update(item.type === 'chunk' ? item.code : String(item.source));
      }
      hash.update(template);
      hash.update(JSON.stringify(precacheAssets));
      const version = process.env.npm_package_version ?? 'dev';
      const cacheName = `vmi3-cache-${version}-${hash.digest('hex').slice(0, 8)}`;
      this.emitFile({
        type: 'asset', fileName: 'sw.js',
        // replaceAll : un placeholder cité dans un commentaire du
        // template ne doit pas absorber le remplacement (vécu).
        source: template
          .replaceAll('__CACHE_NAME__', cacheName)
          .replaceAll('__PRECACHE_ASSETS__', JSON.stringify(precacheAssets)),
      });
    },
  };
}

// Base relative : fonctionne en local et sous https://<user>.github.io/Vmi3/
export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? 'dev') },
  plugins: [react(), serviceWorkerPlugin()],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      thresholds: {
        'src/domain/**': { lines: 90, branches: 83 },
        'src/protocol/**': { lines: 90, branches: 80 },
        'src/ble/**': { lines: 85, branches: 78 },
      },
    },
  },
});
