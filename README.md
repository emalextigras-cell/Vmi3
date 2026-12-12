# VMI3

PWA **React + TypeScript strict** pour piloter une VMI Purevent en Web Bluetooth
(Chrome Android). Réécriture organisée de Vmi2, centrée d’abord sur une liaison
Bluetooth fiable. Vmi2 reste le repli.

## Architecture

- `src/protocol/` — protocole VMI pur (UUID, CRC, trames, décodage), validé dans Vmi2, testé.
- `src/ble/` — noyau BLE TypeScript pur, sans React : machine à états explicite,
  événements typés (snapshots), verrou Web Locks inter-onglets fail-closed,
  timeouts par étape, activation de notifications rejetée = mode dégradé
  explicite, activation pendante = abandon + réessais bornés au même appareil
  (la promesse pendante bloque la file GATT), déconnexion confirmée avec
  `stopNotifications()`, aucune reconnexion automatique.
- `src/domain/` — diagnostic structuré copiable.
- `src/ui/` — interface React (affichage + intentions uniquement).

## Développement

```bash
npm ci
npm test        # Vitest : protocole + noyau BLE
npm run typecheck
npm run build
npm run dev
```

## Déploiement

GitHub Actions : CI (typecheck + tests + build) et déploiement GitHub Pages
sur `main`. Base relative : l’app fonctionne sous `/Vmi3/`.

## État

Première version : connexion/déconnexion, données en direct (état, pièce,
sondes) via polling des registres 3/6/7, diagnostic copiable.
Pas encore validée sur VMI physique. Historique, imports et analyses à migrer ensuite.
