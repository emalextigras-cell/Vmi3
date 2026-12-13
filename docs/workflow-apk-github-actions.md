# Workflow GitHub Actions — construction automatique de l'APK

L'intégration Muse ne peut pas écrire `.github/workflows/*` : Alexis crée
le fichier lui-même dans le dépôt Vmi3 (github.com/emalextigras-cell/Vmi3 →
Add file → Create new file → nom `.github/workflows/apk.yml`), avec le
contenu exact ci-dessous. Ensuite, chaque push sur `main` construit l'APK,
téléchargeable dans l'onglet **Actions** du dépôt (artefact `Vmi3-debug-apk`).

Prérequis : le code natif (`android/`, `capacitor.config.ts`, dépendances
Capacitor de `package.json`) doit d'abord être poussé sur `main`.

```yaml
name: Construire l'APK Android

on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  apk:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: 21
      - name: Installer les dépendances
        run: npm ci
      - name: Tests et build web
        run: |
          npm test
          npm run build
      - name: Synchroniser Capacitor
        run: npx cap sync android
      - uses: gradle/actions/setup-gradle@v4
        with:
          gradle-version: '8.11.1'
      - name: Construire l'APK debug
        working-directory: android
        run: gradle assembleDebug
      - name: Publier l'APK
        uses: actions/upload-artifact@v4
        with:
          name: Vmi3-debug-apk
          path: android/app/build/outputs/apk/debug/app-debug.apk
```

Notes :

- APK **debug** signé avec la clé de debug par défaut de Gradle : installable
  manuellement, mises à jour par-dessus possibles tant que la signature ne
  change pas. Pour une signature stable entre builds locaux et CI, il faudra
  un keystore dédié en secret GitHub — étape ultérieure si besoin.
- `npm ci` exige un `package-lock.json` à jour dans le dépôt.
- Le SDK Android est préinstallé sur les runners `ubuntu-latest`.
- Le dépôt ne contient aucun binaire (snapshot GitHub texte seulement) :
  pas de `gradle-wrapper.jar` (Gradle est installé par `setup-gradle`,
  version alignée sur `gradle-wrapper.properties`), et les icônes/splash
  PNG de Capacitor sont remplacés par des drawables vectoriels XML
  (`res/drawable/ic_launcher*.xml`, `res/drawable/splash.xml`).
