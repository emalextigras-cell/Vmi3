/* Service worker VMI3 — template généré en dist/sw.js par vite.config.ts.
   Chemins relatifs (GitHub Pages /Vmi3/).

   Hors ligne / mise à jour sûre (audit 13/12/2026) :
   - le précache contient l'index ET les assets JS/CSS hashés du build
     (liste injectée au build) : avant, seuls index/manifest/icône
     étaient précachés, les assets n'entraient en cache qu'après un
     passage réseau sous contrôle du SW — page blanche hors ligne après
     première visite ou mise à jour ;
   - l'installation n'active la nouvelle version (skipWaiting) qu'après
     précache COMPLET (addAll atomique) : si un asset manque, l'ancienne
     version continue de servir, jamais un mélange index nouveau / JS
     absent ;
   - à l'activation, on garde le cache précédent en plus du nouveau :
     une page encore ouverte sur l'ancienne version peut réclamer un
     chunk hashé paresseux (ex. fallback web Capacitor) ; il est servi
     depuis l'ancien cache. Les caches plus vieux sont supprimés ;
   - le repli index.html ne vaut que pour les navigations : servir du
     HTML à la place d'un JS absent masquait l'erreur en page blanche. */
const CACHE = '__CACHE_NAME__'; // injecté au build (version + empreinte du bundle)
const BUILD_ASSETS = __PRECACHE_ASSETS__; // injecté au build : ['./assets/index-<hash>.js', ...]
const PRECACHE = [...new Set([
  './', './index.html', './manifest.webmanifest', './icon.svg', ...BUILD_ASSETS,
])];
// vendor/xlsx (~950 Ko, import XLSX paresseux) : pas précaché à chaque
// mise à jour, mais cache-first dès le premier usage en ligne.
const STATIC_PATHS = new Set(
  [...PRECACHE, './vendor/xlsx.full.min.js']
    .map((p) => new URL(p, self.registration.scope).pathname),
);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      const ours = keys.filter((k) => k.startsWith('vmi3-cache-') && k !== CACHE);
      // keys() est en ordre de création : le dernier autre cache est le
      // précédent immédiat, conservé pour les pages encore ouvertes.
      const previous = ours[ours.length - 1];
      return Promise.all(
        ours.filter((k) => k !== previous).map((k) => caches.delete(k)),
      );
    }).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return; // ex. API GitHub : jamais cachée

  if (event.request.mode === 'navigate') {
    // Réseau d'abord (nouvelle version dès qu'elle est en ligne), repli
    // sur l'index précaché hors ligne — ses assets sont précachés aussi.
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(CACHE).then((c) => c.put('./index.html', copy));
          }
          return response;
        })
        .catch(async () => (await caches.match('./index.html'))
          ?? new Response('VMI3 hors ligne et non encore en cache.', { status: 503 })),
    );
    return;
  }

  if (STATIC_PATHS.has(url.pathname) || url.pathname.includes('/assets/')) {
    // Assets hashés immuables : cache d'abord (tous caches, donc aussi
    // le précédent pour une ancienne page), réseau en secours + mise
    // en cache. Échec = 504 explicite, pas de HTML déguisé en JS.
    event.respondWith(
      caches.match(event.request).then((hit) => hit ?? fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(CACHE).then((c) => c.put(event.request, copy));
          }
          return response;
        })
        .catch(() => new Response('Asset indisponible hors ligne.', { status: 504 }))),
    );
    return;
  }

  // Autres GET même origine : réseau d'abord, cache en repli.
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          void caches.open(CACHE).then((c) => c.put(event.request, copy));
        }
        return response;
      })
      .catch(async () => (await caches.match(event.request))
        ?? new Response('Indisponible hors ligne.', { status: 504 })),
  );
});
