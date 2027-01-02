# Vmi3

Lecture et analyse d'une VMI Ventilairsec Purevent, conseil seulement,
aucun pilotage. Projet non officiel, sans lien avec Ventilairsec.

Le fabricant ne fournit pas d'outil d'analyse pour les propriétaires.
Vmi3 décode le protocole Bluetooth, conserve les relevés reçus et
leurs archives sources, sans inventer les mesures absentes, affiche températures et humidités dedans/dehors, et conseille les
heures où le mode 2 assèche vraiment, avec les raisons. Aucune
commande de réglage, aucun contournement de l'accès professionnel.
Matériel observé : Purevent firmware 6.4.2 ; un autre modèle ou
firmware peut différer, les écarts rapportés aident le projet.

## Installation

- Android : APK signé lorsqu'une Release est publiée manuellement,
  mise à jour par-dessus sans perte de données. Ne jamais désinstaller sans sauvegarde
  exportée hors du téléphone.
- Web : version PWA sur GitHub Pages, navigateur compatible Web
  Bluetooth ; sur certains téléphones la reconnexion web coince,
  l'APK natif contourne.
- Documentation publique : protocole et niveaux de preuve dans
  `docs/protocole-public.md`. L'index de reprise interne n'est pas une
  documentation contributeur ; sa publication éventuelle demande une
  décision et une relecture séparées.

- Android natif et version web secondaire.
- Tests automatisés, dont des rejeux sur diagnostics réels et des
  cas synthétiques bornés, critères de décision écrits d'avance.
- Protocole documenté avec niveaux de preuve : certain, probable,
  inconnu. Une étiquette se gagne par l'observation.
- Licence MIT. Contributions bienvenues, voir CONTRIBUTING.md.


Application **React + TypeScript strict + Vite**, en **application
Android native** (Capacitor, Bluetooth natif), voie principale sur le
téléphone d'essai, et version web secondaire (PWA GitHub Pages, Web
Bluetooth) pour une VMI Purevent. Réécriture organisée de Vmi2 (qui reste le
repli, intact). Aucune commande manuelle de réglage pour l'instant :
connexion, données en direct, mise à l'heure comme VMI+, historique,
imports CSV/XLSX, accueil décisionnel (synthèse prudente, confiance affichée),
analyses hygrométriques sur période fixe ou personnalisée, graphiques
nettoyés, vue d'ensemble des données, rapports, diagnostic. En direct :
fraîcheur par flux Bluetooth et filtre anti-saut signalé.

## Architecture

- `src/protocol/` — protocole VMI pur (UUID, trames, checksum, historique
  0x30), vérifié contre capture BTSnoop VMI+ et références publiques.
- `src/ble/` — noyau BLE sans React : machine à états explicite
  (`session.ts`, orchestration), transfert d'historique
  (`history-transfer.ts`), canal de commande sérialisé
  (`command-channel.ts` : toutes les écritures GATT une à la fois),
  adaptateur natif Capacitor
  (`native.ts`), wake lock, timeouts par étape, aucune reconnexion auto.
- `src/domain/` — relevés, psychrométrie, qualité, analyses, import
  (CSV quoté compris), rapports/sauvegardes, stockage IndexedDB.
- `src/ui/` — coquille React (`App.tsx`) + composants d'onglets et de
  sections (`ui/tabs/` : Accueil, Graphiques, Analyses, Historique et
  Données, plus Direct et Diagnostic repliés dans l'Accueil),
  éléments partagés (`ui/common.tsx`), graphiques SVG sans dépendance.

Stockage : historique BLE, imports et archives sources originales
(SHA-256) en IndexedDB ; l'ancienne clé localStorage n'est lue que
pour migration sans perte. Sauvegarde au format v6, restauration
des sauvegardes Vmi2 v1-v3.

## Développement

```bash
npm ci
npm test        # Vitest (TZ Europe/Paris)
npm run typecheck
npm run lint    # Biome
npm run build
npm run dev
```

## Déploiement

GitHub Actions sur `main`, dans les workflows présents dans ce dépôt :
CI (vérification du vendor, typecheck, lint, tests avec couverture,
build, job séparé bloquant `npm audit --omit=dev --audit-level=high`
sur les dépendances livrées, plus construction et lint d'un APK
Android **debug** de contrôle via `setup-gradle` épinglé par SHA,
sans `gradle-wrapper.jar` dans le dépôt) et déploiement GitHub Pages
(https://emalextigras-cell.github.io/Vmi3/) après typecheck, lint,
tests avec couverture et build. L'APK debug de CI n'est ni l'APK
release signé avec la clé fixe, ni un artefact publié, ni une Release.
La chaîne release signée existe (`.github/workflows/apk.yml`) mais en
déclenchement manuel seul (`workflow_dispatch`, décision du 2 janvier
2027) : aucun push de code ne construit, ne signe ni ne publie d'APK.
Publier reste une étape finale explicite, lancée à la main depuis
l'onglet Actions sur `main` seulement sur décision de publication.

## Mise à jour intégrée (Android)

L'application sait vérifier une Release GitHub si elle existe ; sa
publication reste manuelle et sur décision : le workflow APK
(`.github/workflows/apk.yml`) ne se déclenche qu'à la main
(`workflow_dispatch`), aucun push ne la publie automatiquement.
Côté application,
`src/domain/update.ts` compare le versionCode installé à la dernière
Release (`/releases/latest` de l'API GitHub, dépôt public, aucun secret)
et signale une mise à jour disponible avec son lien de téléchargement,
ses notes et sa date ; hors-ligne ou sans Release publiée, la
vérification échoue proprement sans bloquer l'application.

## Limites connues

- Web Bluetooth : sur certains téléphones (Pixel 9 Pro XL constaté), la
  pile Android/Chrome coince après une session web ; l'APK natif contourne.
- Transfert d'historique : garder l'app au premier plan ; le compteur
  annoncé est la taille du tampon rapportée par l'appareil (824 sur
  le matériel observé), la fin peut arriver par
  inactivité ou dès recouvrement des dates déjà connues.
- P1 avant préchauffage et P0 après sont des étiquettes documentées,
  cohérentes avec les observations sur le matériel observé mais non
  confirmées directement sur le firmware 6.4.2 ; d'autres étiquettes
  restent probables ou inconnues, voir `docs/protocole-public.md`.
  Seuils hygrométriques
  heuristiques, énergie estimée (préchauffage exclu) : méthode et
  limites affichées dans l'application.
