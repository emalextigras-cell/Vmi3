# Permissions CI et audit des dépendances — 13/12/2026

Suite de l'audit complet (`docs/audit-complet-2026-12-13.md`, §5).
L'intégration Muse ne peut pas écrire `.github/workflows/*` ni
`.github/dependabot.yml` : les contenus exacts à coller sont ci-dessous,
Alexis les crée/remplace lui-même dans le dépôt GitHub.

## État actuel des permissions

| Workflow | Permissions déclarées | Verdict |
| --- | --- | --- |
| `.github/workflows/ci.yml` | **aucune** | À corriger : hérite du défaut du dépôt, qui peut être `write` sur tout. Le job ne fait que lire le code et lancer les tests. |
| `.github/workflows/deploy.yml` | `contents: read`, `pages: write`, `id-token: write` | Correct : minimum requis pour GitHub Pages. Rien à changer. |
| `.github/workflows/apk.yml` | `contents: write` (contenu proposé dans `docs/workflow-apk-github-actions.md`, pas encore dans le dépôt local) | Nécessaire et suffisant : `gh release create/upload` crée le tag et la Release avec le `GITHUB_TOKEN` du run. Un seul job, donc le déclarer au niveau workflow ou job revient au même. |

## Changement proposé : `ci.yml` en lecture seule

Remplacer le contenu de `.github/workflows/ci.yml` par (ajouts : le bloc
`permissions` en lecture seule et l'étape `npm run lint` — Biome existait
dans `package.json` mais la CI ne l'exécutait pas, audit externe du
13/12/2026 au soir) :

```yaml
name: CI
on:
  push:
    branches: [main]
  pull_request:
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run lint
      - run: npm run typecheck
      - run: npm test
      - run: npm run build
```

## Audit des dépendances du 13/12/2026

`npm audit` reste **bloqué dans l'environnement Muse** : le proxy
registre répond `403 Forbidden - POST
https://registry.npmjs.org/-/npm/v1/security/audits/quick -
policy_denied`. Ce n'est pas un problème du dépôt, et contourner le
proxy n'est pas une option. Vérifications alternatives effectuées :

- **`npm audit signatures`** : 197/197 paquets installés avec signature
  registre vérifiée, 74 avec attestation de provenance. Aucun paquet
  altéré ou non signé.
- **`npm outdated`** : `Wanted = Current` pour tout — aucun retard dans
  les plages semver déclarées. Seules des **majeures** sont disponibles
  (migrations à planifier, pas des correctifs) : Capacitor
  7.6.11 → 9.2.0, `@capacitor-community/bluetooth-le` 7.3.2 → 8.4.0,
  Vite 6.4.6 → 8.4.2, Vitest 3.2.7 → 5.1.2, TypeScript 5.9.3 → 7.0.2,
  `@vitejs/plugin-react` 4.7.0 → 6.3.1. React 19.3.1, Biome 2.6.11 et
  les `@types/react*` sont à jour.
- **Lockfile** (`package-lock.json`, v3) : 256 paquets, tous avec
  `integrity`, tous résolus depuis `registry.npmjs.org` (aucune source
  git/HTTP), `npm ci --dry-run` OK (lockfile en phase avec
  `package.json`), `npm ls --depth=0` sans erreur.
- **Hors npm** : SheetJS 0.20.3 vendorisé dans
  `public/vendor/xlsx.full.min.js` — invisible pour `npm audit` et
  Dependabot, surveillance manuelle (déjà noté par l'audit).

Ce qui reste à faire côté Alexis (une fois) : lancer `npm audit` sur sa
machine, ou activer les alertes Dependabot (dépôt → Settings → Code
security → Dependabot alerts) — côté GitHub, rien ne bloque l'audit.
Une étape `npm audit --audit-level=high` dans `ci.yml` n'est **pas**
proposée pour l'instant : tant que le premier audit n'est pas connu
propre, elle risquerait de mettre la CI au rouge d'emblée ; à ajouter
après ce premier passage.

## Changement proposé : Dependabot

Créer `.github/dependabot.yml` avec :

```yaml
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 5
    groups:
      minor-and-patch:
        update-types:
          - minor
          - patch
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 5
```

Les mineures/correctifs npm arrivent groupés en une PR par semaine ;
les majeures (Capacitor, Vite…) restent des PR séparées à relire une
par une, ce qui convient à des migrations. Les actions GitHub
(`actions/checkout@v4`, etc.) sont aussi suivies. Dependabot ne couvre
pas SheetJS vendorisé.


## Re-vérification du 13/12/2026 au soir (lot 0.6.0)

- `npm audit` : toujours 403 `policy_denied` du proxy registre, endpoint
  d'audit refusé. Tentative OSV (`api.osv.dev/v1/querybatch`, 256 paquets
  du lockfile) : timeout réseau, aucun résultat — pas un « aucune
  vulnérabilité » déguisé.
- `npm audit signatures` : 197 paquets à signature vérifiée, 74 avec
  attestation de provenance.
- `npm outdated` : `Wanted = Current` partout, aucune mise à jour dans
  les plages déclarées ; seules des majeures existent (Capacitor 9,
  Vite 8, Vitest 5, TypeScript 7…), migrations à planifier, non forcées.
- Conclusion honnête : intégrité des paquets vérifiée, audit de
  vulnérabilités toujours impossible depuis cet environnement. Dependabot
  côté GitHub reste le moyen de le couvrir.

## Provenance SheetJS vendorisé — contrôle local 20/12/2026

- Fichier : `public/vendor/xlsx.full.min.js`, SheetJS 0.20.3 selon l'audit des dépendances, chargé seulement à l'import XLSX.
- SHA-256 du fichier local : `cc015130aa8521e7f088f88898eba949ccdcbfb38df0bd129b44b7273c3a6f41`.
- SRI SHA-384 dans `src/domain/import.ts` : `sha384-EnyY0/GSHQGSxSgMwaIPzSESbqoOLSexfnSMN2AP+39Ckmn92stwABZynq1JyzdT`, revérifié localement le 20/12/2026 contre le fichier vendorisé.
- Limite : ce contrôle prouve que le fichier chargé est celui du dépôt, pas qu'il est exempt de vulnérabilité. SheetJS reste hors npm audit et Dependabot ; toute mise à jour doit remplacer le fichier, recalculer SHA-256 et SRI, puis relancer les tests d'import XLSX.
