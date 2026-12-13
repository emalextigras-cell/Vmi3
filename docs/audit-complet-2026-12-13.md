# Audit complet Vmi3 — 13/12/2026

Demande d'Alexis : architecture, optimisation, cohérence, facilité d'ajout
de fonctions sans abîmer le code. Audit sur preuves (fichier:ligne),
correctifs bornés implémentés le jour même, gros chantiers proposés chiffrés
sans les lancer en surprise. Périmètre : aucune commande manuelle VMI,
Vmi2 intact.

## Verdict global

Base saine pour une application personnelle mono-utilisateur : couches
réelles (protocol pur / ble sans React / domain / ui), TypeScript
strictement typé (aucun `any`), protocole et session BLE bien testés,
CI + APK signé automatisés. Les faiblesses sont concentrées : deux gros
modules (`src/ble/session.ts` ~1 150 lignes, `src/ui/App.tsx` ~580),
le chemin natif de production sans test direct, des échecs de stockage
silencieux (corrigés), et la fin de transfert historique qui pouvait
paraître bloquée (corrigée, voir §1). Aucun bloquant de sécurité trouvé :
aucun secret dans le code, permissions Android minimales
(BLUETOOTH_SCAN neverForLocation, BLUETOOTH_CONNECT, localisation ≤ API 30),
pas de `dangerouslySetInnerHTML`.

## 1. Bug physique historique 747/824 — analysé et corrigé

Diagnostic d'Alexis (17:25) : connexion rapide (4,8 s), transfert terminé
par inactivité 20 s à +477 s, 747/824 lignes, 120 « lacunes », trou de
~120 s corrélé aux libérations wake-lock « page masquée ».

Causes établies dans le code :

1. **Fin trompeuse** : l'inactivité (20 s) était réarmée par chaque
   fragment accepté **et chaque trame invalide**
   (`onHistoryInvalid` → `armHistoryInactivity`). Un flot de trames
   corrompues prolongeait le transfert indéfiniment ; à l'inverse,
   l'arrière-plan Android bride la WebView, d'où l'impression de blocage.
2. **824 ≠ lignes occupées** : compteur = taille du tampon (800/824 au
   transfert précédent, 747 ici). La fin par compteur est donc
   rarement atteignable ; la vraie fin est l'inactivité.
3. **120 lacunes ≠ 120 lignes** : le compteur incrémentait par incident
   (trame invalide, trou de séquence, doublon contradictoire), d'où
   747 + 120 > 824. Lignes annoncées non reçues ≈ 824 − 747 = 77.
4. **Borne d'arrêt jamais armée après lacunes** : `baselineKeys` ne
   gardait que les lignes non partielles ; un transfert avec lacunes
   marquait tout partiel, donc le suivant retéléchargeait tout.
   (Cas d'Alexis : app réinstallée, local vide — retéléchargement
   complet alors légitime, rien à recouvrir.)

Correctifs livrés (commits `4d0dc39`, `f231b54`, tests de régression) :

- Fin fiable triple : inactivité fragments 20 s, **aucune nouvelle ligne
  utile 90 s** (les trames invalides ne réarment plus rien), **borne
  absolue 12 min**. Lignes reçues toujours conservées, journalisation
  explicite dans le diagnostic.
- **Arrêt à la date déjà connue** (exigence Alexis) : borne = toutes les
  clés locales, partielles comprises ; arrêt après 3 lignes connues
  consécutives (ordre décroissant), journalisé. Clé date+compteur :
  pas de faux recouvrement sur dates 2018 reconstruites.
- Comptage clarifié : « incidents de réception » + estimation des lignes
  annoncées non reçues, dans l'UI, le message final et le diagnostic.
- UI : avertissement « garde l'application au premier plan », pourcentage
  de progression, bouton « Terminer et conserver les lignes reçues ».

Reste à prouver physiquement : taux de trames checksum invalide/en-tête
absent bien supérieur à la capture VMI+ (~14/1 880). Hypothèses non
tranchées : bridage arrière-plan (perte de notifications → trous de
séquence), MTU natif du plugin, ou corruption réelle VMI accentuée.
Piste proposée (§6) : journaliser la longueur des trames invalides et
demander un MTU explicite via le plugin si l'API le permet, puis comparer
un transfert premier plan strict vs arrière-plan.

## 2. Architecture et extensibilité

Constats (gravité) :

- **Important** — `session.ts` concentre connexion, stratégies, polling,
  horloge, historique, wake lock, diagnostic (~40 champs privés).
  Découpage proposé sans changer le comportement : extraire
  `HistoryTransfer` (état + timers + fin) et `ConnectionAttempts`
  (stratégies), session = orchestration + snapshot. ~0,5-1 j avec tests
  existants comme filet.
- **Important** — `App.tsx` monolithique : 5 onglets, état global,
  imports/exports, analyses. Ajouter un onglet = modifier ce fichier à
  4 endroits (TABS, rendu conditionnel, état, calculs). Découpage
  proposé : `ui/tabs/*.tsx` + `ui/hooks/useRecords.ts`, App = coquille.
  ~0,5 j.
- **Mineur** — frontière domain→ble : `domain/diagnostic.ts` importe
  `ble/types` ; acceptable (types seuls) mais à inverser si le domaine
  grossit. `ble/session.ts` importe `domain/history` (stockage) :
  couplage assumé, injectable.
- **Mineur** — pas de registre d'analyses : chaque analyse est câblée à
  la main dans App (useMemo + carte + graphique). Ajouter une analyse
  = 3 touches dans App + 1 fonction domain. Un registre
  `{id, titre, calculer, rendre}` deviendra rentable à la 8e analyse.
- Positif : protocol pur testable, adaptateur natif derrière les
  interfaces Web Bluetooth (ajout d'une plateforme = un adaptateur),
  types discriminés (`VmiNotification`), erreurs typées, journal
  structuré plafonné (200 entrées).

## 3. Performance

- **Corrigé** — graphiques : `visible` recréé à chaque rendu invalidait
  le `useMemo` (recalcul à chaque trame directe) ; `Math.min(...spread)`
  remplacé par boucle (risque stack sur gros imports) ; viewBox 640→420
  pour lisibilité téléphone.
- **Corrigé** — analyses calculées même sur l'onglet Direct : désormais
  seulement pour l'onglet actif (Analyses/Données/Historique).
- **Mineur** — bundle JS 329 Ko (103 Ko gzip), SheetJS 952 Ko chargé
  paresseusement seulement à l'import XLSX : correct. Démarrage natif
  dominé par la WebView, rien d'anormal.
- **Mineur** — `hourlyProfile` filtre 24 fois (O(24n)) : négligeable à
  800 lignes, à revoir si imports de dizaines de milliers de relevés.
- Snapshot session recréé à chaque événement : adapté à l'échelle
  (polling 12 s, fragments ~14/s pendant transfert, rendu borné).

## 4. Robustesse et données

- **Corrigé (important)** — échecs IndexedDB avalés et booléens ignorés
  dans l'UI : un import pouvait sembler réussi puis disparaître.
  Désormais : archive non enregistrée = import interrompu avec message ;
  relevés non enregistrés = avertissement explicite.
- **Important, à valider physiquement** — exports par blob +
  `a.click()` sans branche native : dans une WebView Capacitor, le
  téléchargement peut ne rien faire. Si confirmé : plugin
  Filesystem/Share (~0,5 j). Idem presse-papiers diagnostic.
- **Mineur** — service worker : ne met plus en cache que les réponses
  `ok` (corrigé), cache bumpé `vmi3-cache-15` ; le bump reste manuel,
  point d'oubli connu.
- Positif : timeouts partout, génération anti-course, déconnexion
  confirmée, limites anti zip-bomb XLSX, archivage SHA-256 avant parsing,
  doublons contradictoires exclus, sauvegarde/restauration Vmi2.

## 5. Tests, qualité, CI

- 58 → **63 tests** : régressions historique (flot invalide, arrêt date
  connue), aller-retour sauvegarde v4 + corrompue, budget XLSX,
  diagnostic hebdomadaire/modes.
- **Corrigé** — `TZ=Europe/Paris` dans `npm test` (le test DST ne
  s'exécutait jamais en CI UTC) ; `capacitor.config.ts` typechecké ;
  `noUnusedLocals/Parameters` activés (1 paramètre mort trouvé et corrigé).
- **Important, proposé** — `ble/native.ts` (chemin de production APK)
  sans test direct : mock de `BleClient`, ~0,5 j. Idem `storage.ts`
  (fake IndexedDB) et UI (jsdom + Testing Library) si l'UI grossit.
- **Proposé** — lint/format (Biome, un outil), `npm audit` + Dependabot,
  `permissions: contents: read` sur ci.yml, couverture mesurée.
  SheetJS vendorisé hors audit npm : surveiller manuellement.
- **Corrigé** — version affichée dans l'onglet Diagnostic et le
  diagnostic copiable (`__APP_VERSION__` depuis package.json).
  Reste : aligner `versionName` Android sur package.json, et le risque
  `run_number` repartant à 1 si apk.yml est recréé (versionCode).

## 6. Cohérence produit / UI

- **Corrigé** — contrastes warning/error (AA), cibles tactiles ≥ 44 px
  (onglets, chips), `:focus-visible`, période libellée dans Historique
  et Données (elle pilotait des écrans sans l'afficher), README réécrit
  à l'état réel, diagnostic « Environnement » au lieu de « Navigateur »
  en APK.
- **Mineur, proposé** — hiérarchie h2/h3, sémantique tablist, résumé
  textuel des graphiques, icônes PWA maskable/PNG, état de chargement
  initial des données, désactivation pendant import.

## 7. Chantiers proposés, chiffrés, non lancés

1. Service de premier plan Android pendant le transfert (notification
   persistante) : supprime le bridage arrière-plan à la racine.
   ~1 j + validation physique. Alternative légère déjà livrée :
   avertissement premier plan + fin fiable.
2. Découpage session.ts / App.tsx : ~1 j, filet = 63 tests.
3. Tests natif + stockage : ~0,5-1 j.
4. Exports natifs Filesystem/Share si blob inopérant en APK : ~0,5 j.
5. Lint Biome + audit deps + permissions CI : ~0,5 j.
6. Investigation MTU/corruption : journaliser longueurs invalides,
   transfert témoin premier plan, comparer. ~0,5 j + essai physique.

## Correctifs livrés avec cet audit

Commits locaux puis push GitHub (CI + APK signé automatiques) :
`4d0dc39` fin de transfert fiable, `f231b54` arrêt date déjà connue,
`10a174a` correctifs bornés (stockage visible, perf, a11y, version,
README, tests, SW cache-15). Validation : 63/63 tests, typecheck strict,
build web OK.

## Addendum 17:33 — flood résiduel après annulation

Diagnostic d'Alexis : annulation à 227 lignes, effacement, nouveau
téléchargement même session → compteur 0x20 non reçu, en-tête jamais
reçu, 2 400 fragments, 0 ligne assemblée. Cause : le flood précédent
continuait, le nouvel assembleur attendait un en-tête `Date;Event;` qui
ne repassait pas et jetait toutes les lignes datées en silence
(`emitLine` avant `dataStarted`).

Correctifs : drainage borné avant transfert (silence 1,5 s requis,
max 20 s, journalisé), resynchronisation de l'assembleur (ligne datée
complète acceptée sans en-tête, en-tête connu d'un transfert précédent
réutilisé, lignes écartées comptées), échec rapide explicite si aucune
ligne assemblée après 30 s de flood, reprise du polling différée de 3 s
après transfert (fragments résiduels → « pas de réponse state »).
Test de régression avec flood résiduel simulé et en-tête manqué.

## Addendum — volets architecture/performance détaillés

Correctifs bornés supplémentaires livrés : émission historique coalescée
(1 rendu/25 fragments au lieu de 14/s), waiters à identité (plus de
suppression croisée), validation taille/format avant archivage, plafond
100 000 lignes importées, archives listées par curseur sans charger tous
les base64, validation des relevés restaurés/chargés + ErrorBoundary,
connexion/déconnexion natives sérialisées avec génération anti-liaison
fantôme, localisation grossière fusionnée retirée du manifest,
`allowBackup=false`, keystore ignoré par git, `decodeHistoryFrame`
dédupliqué sur le décodeur unique, `BUSY` exhaustif vérifié par le
compilateur, échec SheetJS non mis en cache définitivement.

Constats restants proposés : cycle de couches domain↔ble (casser par le
haut), registre de capteurs (non recommandé avant besoin réel), canal de
commande sérialisé à construire avant toute commande manuelle, snapshot
historique exposant le store vivant, métadonnées d'archives en store
dédié, validation CSV quotée.

## Addendum — fin des chantiers proposés (version 0.3.0, 13/12/2026 soir)

Demande d'Alexis : terminer les modifications restantes de l'audit, en une
seule version complète et vérifiée (mise à jour intégrée active).

Fait :

1. **Découpage session.ts** (1 183 → ~900 lignes) : `HistoryTransfer`
   extrait (`src/ble/history-transfer.ts`, état/timers/fin du transfert,
   dépendances injectées, comportement inchangé, filet = tests session).
   Snapshot historique en copie défensive (le store vivant n'est plus
   exposé). Reste dans session.ts : connexion/stratégies/polling, assumé.
2. **Découpage App.tsx** (701 → ~290 lignes) : coquille + `ui/tabs/*.tsx`
   (un composant par onglet) + `ui/common.tsx`. Sémantique tablist/tab/
   tabpanel, fieldset période, clés de journal stables, override Biome
   App.tsx retiré, état de chargement initial, bouton import désactivé
   pendant l'import, résumé textuel sous chaque graphique.
3. **Canal de commande sérialisé** (`src/ble/command-channel.ts`, testé) :
   toutes les écritures GATT existantes (polling, horloge, historique)
   passent par la file (priorités, remplacement du polling en attente,
   timeouts, annulation des attentes à la déconnexion). Aucune commande
   manuelle ajoutée : la priorité `manual` est réservée, documentée.
4. **Tests du chemin natif** (`src/ble/native.test.ts`, BleClient mocké) :
   sélection, connexion/déconnexion sérialisées, anti-liaison fantôme,
   découverte, notifications, écritures. Stockage déjà testé (0.2.0).
5. **Investigation trames corrompues** : longueur des trames invalides
   journalisée, MTU négocié journalisé à la connexion (natif, le plugin
   demande déjà un MTU). Reste l'essai physique comparatif premier plan.
6. **Divers** : `hourlyProfile` en un passage, parseur CSV quoté complet
   (testé), cycle domain→ble cassé (`formatDiagnostic` dans `ble/`,
   shim de ré-export conservé car le push snapshot ne supprime pas),
   nom de cache service worker généré au build (version + empreinte,
   plus de bump manuel), version 0.3.0 alignée package/Android.
7. **Dépendances/CI** : voir `docs/permissions-ci-et-dependances.md`
   (`npm audit` toujours 403 côté registre ; signatures 197/197,
   aucune mise à jour mineure ; `permissions: contents: read` proposé
   pour ci.yml et Dependabot, à coller par Alexis car les workflows
   ne sont pas modifiables par l'intégration).

Reste proposé, non forcé : métadonnées d'archives en store dédié
(migration IndexedDB, valeur faible), registre d'analyses (à la 8e
analyse), icônes PWA maskable PNG (binaires non poussables par
snapshot), migrations majeures de dépendances (Capacitor 9, Vite 8…),
essai physique MTU/corruption et du service de premier plan.


## Mise à jour du rapport — 13/12/2026 au soir, état 0.6.0 (build 113)

Le corps du rapport ci-dessus décrit l'état au moment de l'audit
(0.3.0) ; il n'est pas réécrit. Depuis, en versions regroupées
vérifiées : accueil décisionnel et refonte visuelle façon météo
(0.4.0/0.5.0), données de base intérieur/extérieur et section
Réglages restaurées dans l'Accueil, dernières valeurs connues dans
Direct déconnecté, puis lot d'audits externes (0.6.0, 266 tests) :
médianes excluant les placeholders, tendance hebdomadaire calendaire,
historique BLE migré en IndexedDB avec rétention explicite, service
de premier plan `connectedDevice`, arrêt anticipé seulement sur
historique certifié + bouton « Tout retélécharger », persistance au
fil de l'eau pendant transfert, températures négatives live en int8,
dates XLSX sérielles corrigées, CSV analytique sans placeholders,
déduplication import/restauration, sauvegarde incluant les archives
sources, message d'effacement exact, précache service worker des
assets, erreurs de partage Android affichées.

Restant : coller les workflows corrigés (`ci.yml` lecture seule +
lint, `apk.yml` avec `paths-ignore` documentation — contenus exacts
dans `docs/permissions-ci-et-dependances.md` et
`docs/workflow-apk-github-actions.md`), audit de vulnérabilités des
dépendances impossible depuis l'environnement (403 registre, OSV en
timeout ; signatures vérifiées), migrations majeures de dépendances,
commandes manuelles toujours hors périmètre, analyse thermique
différée à la demande d'Alexis.
