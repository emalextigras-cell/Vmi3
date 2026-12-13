# Workflow GitHub Actions — construction automatique de l'APK signé

L'intégration Muse ne peut pas écrire `.github/workflows/*` : Alexis crée
(ou remplace) le fichier lui-même dans le dépôt Vmi3
(github.com/emalextigras-cell/Vmi3 → `.github/workflows/apk.yml`), avec le
contenu exact ci-dessous. Ensuite, chaque push sur `main` construit l'APK
**release signé avec la clé fixe**, téléchargeable dans l'onglet **Actions**
du dépôt (artefact `Vmi3-apk`). La signature étant stable, chaque nouvel APK
s'installe par-dessus le précédent en conservant les données locales.

## Secrets à créer une seule fois

Dépôt Vmi3 → **Settings → Secrets and variables → Actions → New repository
secret**, trois secrets :

| Nom | Valeur |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | contenu du fichier `vmi3-release.keystore.base64.txt` (une seule ligne) |
| `ANDROID_KEYSTORE_PASSWORD` | mot de passe du keystore (fichier `mot-de-passe-keystore.txt`) |
| `ANDROID_KEY_ALIAS` | `vmi3` |

⚠️ Les secrets GitHub ne se relisent pas après création. Garder une copie de
sauvegarde du keystore (`vmi3-release.keystore`) et de son mot de passe hors
de GitHub : perdre la clé = impossible de signer une mise à jour installable
par-dessus, désinstallation forcée (perte des données locales) à la clé
suivante. Ne jamais committer le keystore ni le mot de passe dans le dépôt.

## Contenu de `.github/workflows/apk.yml`

```yaml
name: Construire l'APK Android

on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  apk:
    runs-on: ubuntu-latest
    env:
      VERSION_CODE: ${{ github.run_number }}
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
      - name: Décoder le keystore de signature
        env:
          ANDROID_KEYSTORE_BASE64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}
        run: echo "$ANDROID_KEYSTORE_BASE64" | base64 -d > "$RUNNER_TEMP/vmi3-release.keystore"
      - name: Construire l'APK release signé
        working-directory: android
        env:
          ANDROID_KEYSTORE_PASSWORD: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          ANDROID_KEY_ALIAS: ${{ secrets.ANDROID_KEY_ALIAS }}
        run: >
          gradle assembleRelease
          -PVMI3_STORE_FILE="$RUNNER_TEMP/vmi3-release.keystore"
          -PVMI3_STORE_PASSWORD="$ANDROID_KEYSTORE_PASSWORD"
          -PVMI3_KEY_ALIAS="$ANDROID_KEY_ALIAS"
      - name: Publier l'APK
        uses: actions/upload-artifact@v4
        with:
          name: Vmi3-apk
          path: android/app/build/outputs/apk/release/app-release.apk
```

Notes :

- `versionCode` = `github.run_number + 100` (voir `android/app/build.gradle`) :
  chaque build CI a un numéro supérieur au précédent, condition d'une mise à
  jour installable par-dessus. Le build local sans `VERSION_CODE` vaut 100.
- Sans les propriétés `-PVMI3_*`, `assembleRelease` produit un APK non signé
  et `assembleDebug` local continue de fonctionner : aucun secret n'est
  nécessaire pour développer.
- `npm ci` exige un `package-lock.json` à jour dans le dépôt.
- Le SDK Android est préinstallé sur les runners `ubuntu-latest`.
- Le dépôt ne contient aucun binaire (snapshot GitHub texte seulement) :
  pas de `gradle-wrapper.jar` (Gradle est installé par `setup-gradle`,
  version alignée sur `gradle-wrapper.properties`), et les icônes/splash
  PNG de Capacitor sont remplacés par des drawables vectoriels XML
  (`res/drawable/ic_launcher*.xml`, `res/drawable/splash.xml`).
