# Vmi3

Lecture et analyse d'une VMI Ventilairsec Purevent, conseil seulement,
aucun pilotage. Projet non officiel, sans lien avec Ventilairsec.

Le fabricant ne fournit pas d'outil d'analyse pour les propriétaires.
Vmi3 décode le protocole Bluetooth, conserve l'historique complet,
affiche températures et humidités dedans/dehors, et conseille les
heures où le mode 2 assèche vraiment, avec les raisons. Aucune
commande de réglage, aucun contournement de l'accès professionnel.
Matériel observé : Purevent firmware 6.4.2 ; un autre modèle ou
firmware peut différer, les écarts rapportés aident le projet.

## Installation

- Android : APK signé dans les releases GitHub, mise à jour par-dessus
  sans perte de données. Ne jamais désinstaller sans sauvegarde
  exportée hors du téléphone.
- Web : version PWA sur GitHub Pages, navigateur compatible Web
  Bluetooth ; sur certains téléphones la reconnexion web coince,
  l'APK natif contourne.
- Documentation : protocole et niveaux de preuve dans
  `docs/protocole-public.md`, index interne dans `docs/index.md`.

- Android natif (APK signé dans les releases) et version web.
- Plus de 450 tests, dont des rejeux sur diagnostics réels,
  critères de décision écrits d'avance.
- Protocole documenté avec niveaux de preuve : certain, probable,
  inconnu. Une étiquette se gagne par l'observation.
- Licence MIT. Contributions bienvenues, voir CONTRIBUTING.md.


Application **React + TypeScript strict + Vite**, en version web (PWA GitHub
Pages, Web Bluetooth) et **application Android native** (Capacitor, Bluetooth
natif) pour une VMI Purevent. Réécriture organisée de Vmi2 (qui reste le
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

GitHub Actions sur `main` : CI (typecheck + tests + build), déploiement
GitHub Pages (https://emalextigras-cell.github.io/Vmi3/) et construction
de l'APK Android signé (signature fixe via secrets, artefact `Vmi3-apk`,
mises à jour par-dessus sans perte de données). Voir
`docs/workflow-apk-github-actions.md` et `docs/audit-complet-2026-12-13.md`.

## Mise à jour intégrée (Android)

Chaque push sur `main` publie aussi une Release GitHub taguée
`vmi3-<versionCode>` (`versionCode = github.run_number + 100`) contenant
l'asset `Vmi3-<versionCode>.apk`. Côté application,
`src/domain/update.ts` compare le versionCode installé à la dernière
Release (`/releases/latest` de l'API GitHub, dépôt public, aucun secret)
et signale une mise à jour disponible avec son lien de téléchargement,
ses notes et sa date ; hors-ligne ou sans Release publiée, la
vérification échoue proprement sans bloquer l'application. Convention et
workflow exact : `docs/workflow-apk-github-actions.md`.

## Limites connues

- Web Bluetooth : sur certains téléphones (Pixel 9 Pro XL constaté), la
  pile Android/Chrome coince après une session web ; l'APK natif contourne.
- Transfert d'historique : garder l'app au premier plan ; le compteur
  annoncé (824) est la taille du tampon, la fin peut arriver par
  inactivité ou dès recouvrement des dates déjà connues.
- Étiquettes de sondes supposées, seuils hygrométriques heuristiques,
  énergie estimée (préchauffage exclu) : méthode et limites affichées
  dans l'application.
