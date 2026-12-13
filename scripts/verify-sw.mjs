/**
 * Vérification scriptée du service worker généré (audit 13/12/2026) :
 * après `npm run build`, s'assure que dist/sw.js précache bien tous les
 * assets JS/CSS référencés par dist/index.html (sinon page blanche hors
 * ligne), que chaque entrée précachée existe dans dist/, et qu'aucun
 * placeholder du template ne subsiste.
 * Usage : node scripts/verify-sw.mjs [dossierDist]
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dist = process.argv[2] ?? new URL('../dist', import.meta.url).pathname;
const fail = (message) => { console.error(`ÉCHEC sw : ${message}`); process.exitCode = 1; };

const sw = readFileSync(join(dist, 'sw.js'), 'utf8');
const index = readFileSync(join(dist, 'index.html'), 'utf8');

if (sw.includes('__CACHE_NAME__') || sw.includes('__PRECACHE_ASSETS__')) {
  fail('placeholder non remplacé dans dist/sw.js');
}
const cacheMatch = /const CACHE = '(vmi3-cache-[^']+)'/.exec(sw);
if (!cacheMatch) fail('nom de cache vmi3-cache-<version>-<hash> introuvable');
const assetsMatch = /const BUILD_ASSETS = (\[[^\]]*\]);/.exec(sw);
if (!assetsMatch) fail('liste BUILD_ASSETS introuvable dans dist/sw.js');
const buildAssets = assetsMatch ? JSON.parse(assetsMatch[1]) : [];

// Tous les assets référencés par l'index doivent être précachés.
const referenced = [...index.matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+)"/g)]
  .map((m) => `./${m[1]}`);
if (referenced.length === 0) fail('aucun asset référencé trouvé dans dist/index.html');
for (const ref of referenced) {
  if (!buildAssets.includes(ref)) fail(`${ref} référencé par index.html mais absent du précache`);
}
// Chaque asset précaché doit exister dans dist (addAll échouerait sinon,
// et l'ancienne version resterait servie indéfiniment).
for (const asset of buildAssets) {
  if (!existsSync(join(dist, asset))) fail(`${asset} précaché mais absent de dist/`);
}
for (const core of ['./index.html', './manifest.webmanifest', './icon.svg']) {
  if (!sw.includes(`'${core}'`)) fail(`${core} absent du précache de base`);
  if (!existsSync(join(dist, core))) fail(`${core} absent de dist/`);
}

if (!process.exitCode) {
  console.log(`OK sw : cache ${cacheMatch?.[1]}, ${buildAssets.length} asset(s) `
    + `buildé(s) précaché(s) (${buildAssets.join(', ')}), `
    + `${referenced.length} référencé(s) par index.html tous couverts.`);
}
