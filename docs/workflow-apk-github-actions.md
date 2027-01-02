# Workflow GitHub Actions — APK release signé

> **Mise à jour 02/01/2027, ce document est historique.** La chaîne
> existe désormais dans `.github/workflows/apk.yml`, en déclenchement
> **manuel seul** depuis le 02/01/2027 (aucun push ne publie d'APK),
> avec contrôles complets avant publication et écriture limitée au
> job APK. La proposition ci-dessous (push automatique, contenu YAML
> d'époque) est **remplacée** : ne pas la suivre, lire le workflow
> réel et le README. Le reste est conservé comme trace datée.

> Proposition non en vigueur au 28/12/2026 : aucun fichier
> `.github/workflows/apk.yml` n'est présent dans ce dépôt, et aucun
> workflow présent ne construit d'APK **release signé** ni ne publie de
> Release. La CI présente construit seulement un APK **debug** de
> contrôle (`assembleDebug` + `lintDebug`), sans signature release, sans
> artefact publié et sans Release : ce n'est pas la chaîne décrite ici.
> Ne pas décrire cette chaîne comme automatisée avant vérification du
> dépôt distant et décision explicite.

L'intégration Muse ne peut pas écrire `.github/workflows/*` : Alexis crée
(ou remplace) le fichier lui-même dans le dépôt Vmi3
(github.com/emalextigras-cell/Vmi3 → `.github/workflows/apk.yml`), avec le
contenu exact ci-dessous. Si cette proposition est adoptée et le fichier
créé, alors seulement chaque push sur `main` construirait l'APK
(sauf un push de documentation seule, voir `paths-ignore` plus bas)
**release signé avec la clé fixe**, téléchargeable dans l'onglet **Actions**
du dépôt (artefact `Vmi3-apk`) **et publié en Release GitHub**, ce qui
alimente la mise à jour intégrée de l'application (voir plus bas). La
signature étant stable, chaque nouvel APK s'installe par-dessus le
précédent en conservant les données locales.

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
    # Documentation seule : pas de construction ni de Release (donc pas de
    # mise à jour proposée dans l'app pour un simple changement de doc).
    paths-ignore: ['docs/**', '**/*.md']
  workflow_dispatch:

permissions:
  contents: write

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
      - name: Vérifier l'identité et la signature de l'APK
        env:
          ANDROID_KEYSTORE_PASSWORD: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          ANDROID_KEY_ALIAS: ${{ secrets.ANDROID_KEY_ALIAS }}
        run: |
          apk=android/app/build/outputs/apk/release/app-release.apk
          apksigner_bin="$(find "$ANDROID_HOME/build-tools" -name apksigner -type f | sort -V | tail -n 1)"
          test -n "$apksigner_bin"
          "$apksigner_bin" verify --verbose --print-certs "$apk" > "$RUNNER_TEMP/apksigner.txt"
          apk_digest="$(sed -n 's/.*certificate SHA-256 digest: //p' "$RUNNER_TEMP/apksigner.txt" | head -n 1 | tr -d ': ' | tr '[:upper:]' '[:lower:]')"
          key_digest="$(keytool -list -v -keystore "$RUNNER_TEMP/vmi3-release.keystore" -storepass "$ANDROID_KEYSTORE_PASSWORD" -alias "$ANDROID_KEY_ALIAS" | sed -n 's/.*SHA256: //p' | head -n 1 | tr -d ': ' | tr '[:upper:]' '[:lower:]')"
          test -n "$apk_digest"
          test "$apk_digest" = "$key_digest"
      - name: Publier l'APK
        uses: actions/upload-artifact@v4
        with:
          name: Vmi3-apk
          path: android/app/build/outputs/apk/release/app-release.apk
      - name: Publier la Release GitHub (mise à jour intégrée)
        if: github.ref == 'refs/heads/main'
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          version_code=$((VERSION_CODE + 100))
          tag="vmi3-$version_code"
          apk="Vmi3-$version_code.apk"
          cp android/app/build/outputs/apk/release/app-release.apk "$apk"
          if gh release view "$tag" >/dev/null 2>&1; then
            # Re-run du même run (même run_number, donc même versionCode) :
            # la Release existe déjà, on remplace juste l'asset.
            gh release upload "$tag" "$apk" --clobber
          else
            # Ne pas rétrograder la Release « latest » si un run plus
            # récent a déjà publié (pushs rapprochés finis dans le désordre).
            latest_code="$(gh release view --json tagName --jq '.tagName' 2>/dev/null | sed -n 's/^vmi3-\([0-9][0-9]*\)$/\1/p' || true)"
            latest_flag="--latest"
            if [ -n "$latest_code" ] && [ "$latest_code" -gt "$version_code" ]; then
              latest_flag="--latest=false"
            fi
            gh release create "$tag" "$apk" \
              --title "Vmi3 build $version_code" \
              --generate-notes \
              "$latest_flag"
          fi
```

Notes :

- `paths-ignore: ['docs/**', '**/*.md']` : GitHub ne saute le run que si
  **tous** les fichiers du push correspondent aux motifs (tout ce qui est
  sous `docs/`, et les fichiers `.md` à la racine comme dans les
  sous-dossiers). Un push mixte code + documentation construit et publie
  normalement, dès qu'au moins un fichier ne correspond pas aux motifs —
  y compris un changement de `.github/workflows/apk.yml` lui-même, qui
  déclenche donc une construction de validation. Un push documentation
  seule ne crée aucun run : pas d'artefact, pas de Release, pas de
  `run_number` consommé, donc aucun trou dans les `versionCode`. Le
  lancement manuel (`workflow_dispatch`) n'est pas concerné par le filtre
  et construit toujours.
- `versionCode` = `github.run_number + 100` (voir `android/app/build.gradle`) :
  chaque build CI a un numéro supérieur au précédent, condition d'une mise à
  jour installable par-dessus. Le build local sans `VERSION_CODE` vaut 100.
  `VERSION_CODE` passé au job reste `github.run_number` ; l'étape Release
  recalcule `version_code = VERSION_CODE + 100` avec la même formule que
  `build.gradle`, pour nommer tag et asset.
- `permissions: contents: write` est le seul droit ajouté : il autorise le
  `GITHUB_TOKEN` du run à créer le tag et la Release. Aucun jeton personnel
  n'est nécessaire, et l'application n'a besoin d'aucun secret pour lire la
  dernière Release (dépôt public).
- La publication Release ne se fait que depuis `main` : un
  `workflow_dispatch` lancé sur une autre branche produit l'artefact Actions
  sans publier de Release. L'artefact `Vmi3-apk` est conservé en plus de la
  Release, comme avant.
- Re-run d'un run existant : `github.run_number` ne change pas, donc même
  `versionCode`, même tag `vmi3-<versionCode>` ; l'étape détecte la Release
  existante et remplace l'asset (`gh release upload --clobber`) au lieu
  d'échouer. Titre et notes d'origine sont conservés, c'est acceptable :
  c'est le même build logique.
- Sans les propriétés `-PVMI3_*`, `assembleRelease` produit un APK non signé
  et `assembleDebug` local continue de fonctionner : aucun secret n'est
  nécessaire pour développer.
- `npm ci` exige un `package-lock.json` à jour dans le dépôt.
- Le SDK Android et la CLI `gh` sont préinstallés sur les runners
  `ubuntu-latest`.
- Le dépôt ne contient aucun binaire (snapshot GitHub texte seulement) :
  pas de `gradle-wrapper.jar` (Gradle est installé par `setup-gradle`,
  version alignée sur `gradle-wrapper.properties`), et les icônes/splash
  PNG de Capacitor sont remplacés par des drawables vectoriels XML
  (`res/drawable/ic_launcher*.xml`, `res/drawable/splash.xml`).

## Mise à jour intégrée : convention tag/asset

Si le workflow proposé est créé, chaque push sur `main` qui le
déclencherait (donc hors documentation seule, voir `paths-ignore`
ci-dessus) publierait une Release GitHub :

- **tag** : `vmi3-<versionCode>` (ex. `vmi3-142`) ;
- **titre** : `Vmi3 build <versionCode>`, notes générées automatiquement
  depuis les commits (`--generate-notes`) ;
- **asset unique** : `Vmi3-<versionCode>.apk`, l'APK release signé renommé ;
- marquée **latest** (sauf si une Release de versionCode supérieur est déjà
  la latest, cas de runs terminés dans le désordre).

Côté application, `src/domain/update.ts` interroge
`https://api.github.com/repos/emalextigras-cell/Vmi3/releases/latest`,
extrait le versionCode du tag (recoupé avec le nom de l'asset : les deux
doivent concorder), le compare au versionCode installé et renvoie un
résultat typé : à jour, mise à jour disponible (avec l'URL de
téléchargement de l'asset, les notes et la date), ou inconnu. Tant
qu'aucune Release n'existe (état actuel, et avant un éventuel premier
push avec ce workflow proposé),
l'API répond 404 et l'application affiche proprement « vérification
impossible », sans erreur bloquante. Idem hors-ligne ou en cas de réponse
malformée. L'API publique GitHub limite les requêtes non authentifiées à
60/heure par adresse IP : largement assez pour une vérification manuelle
ou au démarrage, pas pour un polling fréquent.
