# Inventaire d'écart Vmi2 → Vmi3

> Établi le 13 décembre 2026 par audit de Vmi2 (lecture seule), des références
> publiques (clemvillon/ha-vmi-purevent, srThibaultP/ha-vmi-plus,
> srThibaultP/vmi-plus-ble) et de la capture BTSnoop VMI+ d'Alexis.
> Consigne d'Alexis : « il y a des bonnes choses à prendre et d'autres à
> surveiller » — chaque élément est classé **repris tel quel**,
> **repris corrigé** ou **écarté**, avec la raison.
> Périmètre décidé le 13/12/2026 : **aucune écriture de réglage** pour
> l'instant (voir §8, documentation seulement).

## 1. État de départ

Vmi3 : BLE natif Android (Capacitor) + web, reconnexion native validée
physiquement sur Pixel 9 Pro XL, données en direct, mise à l'heure,
téléchargement d'historique (800/824 lignes validées), export CSV brut,
wake lock, diagnostic copiable, 44 tests. Page unique, lignes d'historique
brutes en `localStorage`, aucune interprétation des 122 colonnes.

Vmi2 : ~12 500 lignes de modules, 108 fichiers de tests, relevés normalisés
en IndexedDB, import CSV/XLSX, analyses, graphiques SVG, assistant,
sauvegarde. Aucune app native.

## 2. Socle données (prérequis de tout)

| Élément Vmi2 | Verdict | Raison / correction |
|---|---|---|
| Relevés normalisés `VmiRecord` | ✅ repris | Sans interprétation des colonnes, aucune analyse. Parseur partagé flux BLE / import fichier. |
| Mapping colonnes par alias + groupes P0/P1/Asst | ⚠️ repris corrigé | P0 = sortie résistances, P1 = entrée d'air, Asst = salon : étiquettes supposées, confirmées pour un assistant précis. Repli par indices fixes pour les lignes BLE (sans métadonnées). Étiquettes affichées comme supposées. |
| Correction d'horloge par compteur de jours | ⚠️ repris corrigé | Nécessaire (lignes BLE remontant à 2018 par horloge fausse), mais heuristique : date brute toujours conservée et affichée, relevés reconstruits marqués. |
| Relevés d'essais d'usine hors analyses | ⚠️ corrigé 14/12/2026 | Le drapeau Vmi2 visait la date brute avant installation, horloge fausse comprise : le bloc Saison 0 observé est un épisode chaud réel, plus aucune exclusion par code Saison ; seul le plancher de date filtre les journées mal datées. |
| `MIN_VALID = 2025` en dur | ⚠️ corrigé | Paramétré (fenêtre glissante), sinon l'app vieillit mal. |
| IndexedDB | ✅ repris | `localStorage` ne tient ni 100 000 relevés ni les archives. |
| Archivage source original SHA-256 | ✅ repris tel quel | L'original reste récupérable si le parsing échoue ; provenance par relevé. |
| Exclusion d'archive codée en dur (`analysis-exclusions.js`) | ❌ écarté | Spécifique à un export d'Alexis (hash + lignes) ; pas une règle générale. |
| Fusion champ à champ par horodatage | ⚠️ repris corrigé | Peut créer un relevé hybride ; un transfert partiel ne dégrade jamais un relevé complet. |

## 3. Import / export

| Élément | Verdict | Raison |
|---|---|---|
| Import CSV VMI+ (séparateur détecté) | ✅ repris | |
| Import XLSX via SheetJS vendorisé + SRI | ⚠️ repris corrigé | Garder le vendor (0.20.x), **pas** le paquet npm `xlsx` figé en 0.18.5 antérieur aux correctifs de sécurité. |
| `.xls` annoncé | ⚠️ corrigé | Le contrôle ZIP de Vmi2 bloque tout vrai XLS OLE : ne l'appliquer qu'au `.xlsx`, retirer `.xls` de l'annonce. |
| Limites anti zip-bomb, tailles max | ✅ repris tel quel | |
| Dates DST (inexistante rejetée, répétée résolue si prouvée) | ✅ repris tel quel | |
| Ordre jour/mois : CSV jour d'abord, tableur mois d'abord | ⚠️ à surveiller | Hypothèse sur l'export VMI+, asymétrie source d'erreurs silencieuses. Conservée mais signalée dans le compte rendu d'import ; à revalider sur un XLSX réel d'Alexis. |
| Doublons contradictoires exclus en bloc | ✅ repris tel quel | Jamais de choix arbitraire. |
| Sentinelles OFF/NA → null, jamais 0 | ✅ repris tel quel | |
| Export CSV brut 122 colonnes | ✅ déjà présent | |
| Export CSV analytique 25 colonnes (HA/rosée calculées, provenance) | ✅ repris | |
| Sauvegarde JSON restaurable | ⚠️ repris corrigé | Nouveau format v4 Vmi3 ; lecture des sauvegardes Vmi2 v1–v3 pour migrer les données d'Alexis. |
| Export diagnostic IA JSON assaini | ✅ repris | Schéma renommé vmi3, structure conservée, sources originales en opt-in seulement. |
| Effacer l'historique local | ✅ ajouté | Absent de Vmi3, avec confirmation. |

## 4. Psychrométrie et qualité des données

| Élément | Verdict | Raison |
|---|---|---|
| Magnus 17,62/243,12, HA = 216,7·e/(T+273,15), rosée par inversion | ✅ repris tel quel | Vérifié numériquement vs Buck 1981 : écart ≤ 0,3 %, négligeable devant l'incertitude des sondes. Constante 216,7 exacte. |
| Magnus sous 0 °C (eau vs glace, +10 % à −10 °C) | ⚠️ documenté | HA hivernale petite, impact faible sur ΔHA ; limite affichée. |
| HR > 100 % → null | ✅ assumé | Capteur saturé exclu plutôt que clampé. |
| ΔHA = HA salon − HA air entrant comme indicateur central | ✅ repris tel quel | Le préchauffage (chauffage sensible) ne change pas la HA : comparaison valide résistance en marche, contrairement à la HR. |
| Placeholder 20 °C/50 % sur les 3 sondes | ⚠️ repris corrigé | Motif observé en réel, étiqueté « suspect » avec compteur visible, jamais preuve de panne. |
| Pics transitoires isolés (12 °C / 30 pts, voisins stables) | ⚠️ repris corrigé | Seuils physiquement sensés ; exclusion **par champ** et non du relevé entier. |
| Plages de plausibilité uniques −30…70 °C | ⚠️ repris corrigé | 70 °C au salon est absurde : plages par sonde. Une seule définition de validité. |

## 5. Analyses

| Élément | Verdict | Raison |
|---|---|---|
| Périodes asséchant/humidifiant par interpolation ΔHA bornée à 2 h | ✅ repris | Trous jamais extrapolés, comptés en lacunes. |
| Seuil ΔHA ±1 g/m³, tendance ±0,8 | ⚠️ repris corrigé | De l'ordre de l'incertitude combinée de deux sondes HR : bande neutre et incertitude affichées, verdicts formulés en « potentiel », jamais en certitude. |
| Médiane des médianes journalières, jours communs pour comparer | ✅ repris tel quel | Statistiquement propre, poids égal par jour. |
| Profil horaire 24 h, tranches 6 h, saisons | ✅ repris | Une seule définition de saison (Vmi2 en avait deux). |
| Changements rapides 15 pts / 3 g/m³ non normalisés | ⚠️ repris corrigé | Taux par heure et critère HA prioritaire (un saut de HR peut venir de la température). |
| Conseils saisonniers hiver/été, recommandation 24 relevés | ❌ écarté en l'état | Interprétation thermique fragile, trop réactif. Descriptif seulement. |
| Comparaison par mode | ⚠️ repris corrigé | Réétiqueté **« mode brut »** : l'audit Vmi2 dit que `mode` n'est pas la vitesse manuelle. Aucune conclusion « vitesse optimale » (`bestSpeed` mort écarté). |
| Énergie ventilateur interpolée sur points constructeur | ⚠️ estimation étiquetée | Relation non linéaire, pression inconnue, incohérence 99 W vs 169 W max moteur non résolue, **préchauffage 1 800 W exclu** : jamais présenté comme consommation totale. |
| Constantes 184 m³/h / 337 m³ en dur | ❌ écarté | Paramétrées depuis le volume déclaré. |
| Diagnostic hebdomadaire 2×7 jours | ✅ repris | Énergie étiquetée partielle (jours couverts seulement). |
| Assistant à règles / tableau de bord décisionnel | ⚠️ repris corrigé | Constats chiffrés et limites repris ; verdicts « normal / à surveiller » adoucis pour éviter la sur-rassurance des heuristiques. |
| Textes « Méthode et limites » par analyse | ✅ repris tel quel | Distinction mesuré / brut / calculé / estimé partout. |

## 6. Graphiques et direct

| Élément | Verdict | Raison |
|---|---|---|
| Graphiques SVG sans dépendance, non-interpolation, ruptures expliquées | ✅ principe repris, rendu réécrit React | Le DOM impératif Vmi2 n'est pas porté. |
| Rupture sur intervalle médian (400 premiers écarts) | ⚠️ corrigé | Estimation sur toute la série. |
| Échelle Y auto ±10 % | ⚠️ corrigé | Bornes physiques pour HR (0–100) pour ne pas dramatiser. |
| Direct enrichi HA/ΔHA/rosée, fraîcheur par flux | ✅ repris | Précision affichée honnête (entrées BLE entières). |
| Filtre live anti-saut 10 °C/30 % | ⚠️ repris corrigé | Retarde un vrai changement : valeur filtrée signalée comme telle. |
| Capture capteurs 5 min + export | ✅ repris si le temps le permet | Valeur moyenne. |
| Télémétrie d'état persistée + graphique | ✅ repris si le temps le permet | Transitions dédupliquées. |
| Navigation en sections / onglets téléphone | ✅ repris | Direct, Historique, Analyses, Données, Diagnostic. |

## 7. À laisser de côté

Rattrapage manuel borné (valeur basse), replay BTSnoop en UI (outil dev),
migration ancien format localStorage, texte obsolète « nécessite internet »
pour l'import Excel.

## 8. Réglages/commandes VMI — documentation seulement (hors périmètre actif)

Décision Alexis 13/12/2026 : on s'en fiche pour l'instant, aucune écriture
de réglage implémentée.

Ce que les sources confirment (≥2 sources concordantes, en pratique quatre,
mais dérivations en chaîne : ha-vmi-purevent adapté de ha-vmi-plus, Vmi2
dérivé de ha-vmi-purevent ; rien n'est validé sur la machine d'Alexis, sa
capture ne contient aucune écriture de réglage) :

- Format commun : trame classe `0x10`, payload `[registre, 0, 0, 0, valeur]`,
  checksum XOR du corps. Confirmation par trame d'état `0x01` à jour
  (ha-vmi-purevent, Vmi2) ; l'ack `0x23` généralisé de ha-vmi-plus n'est
  observé dans la capture qu'après la mise à l'heure.
- **Pas de conflit 0x1A** : classe de trame `0x1A` = mise à l'heure
  (capture + 3 dépôts, déjà implémentée et validée), registre `0x1A` dans
  une trame classe `0x10` = vacances.
- Registres : surventilation `0x0B` (bascule, relecture offset 33 inversé :
  0 = active), limite été `0x17` (22–37 °C, offset 38 ; borne haute 35
  chez vmi-plus-ble), vitesse `0x18` (0/1/2, offset 34), boost `0x19`
  (1/0, offset 44), vacances `0x1A` (offset 43 ; **sémantique divergente** :
  nombre de jours chez ha-vmi-purevent/Vmi2, 1/0 chez ha-vmi-plus),
  débit fixe `0x1B` (offset 45), consigne préchauffage `0x1C` (12–18 °C,
  offset 35), marche préchauffage `0x2F` (offset 53).
- Dans Vmi2, les 5 réglages avancés sont codés mais **désactivés**
  (`ADVANCED_COMMANDS_ENABLED = false`, « registre non validé sur cette
  VMI ») ; vitesse/boost/vacances y sont actifs avec confirmation par état.
- Générique non confirmé Purevent, à ne pas transposer : LED `0x02`,
  nouveau filtre `0x05`, plages horaires `0x1D`, bypass `0x14/0x15`.
  Exclus partout : reset usine `0x13`, SAV `0xF9–0xFF`, calibration.

## 9. Ordre de migration retenu

1. Socle données : relevés typés, parseur partagé, IndexedDB, archives.
2. Psychrométrie, statistiques, qualité (petits, débloquent tout).
3. Import CSV/XLSX complet + compteurs.
4. Direct enrichi, graphiques, sélection de période.
5. Analyses hygrométrique/temporelle/hebdomadaire, fonctionnement/énergie
   réétiquetés, assistant descriptif.
6. Rapports : CSV analytique, sauvegarde v4 (+ lecture Vmi2), diagnostic IA.
7. UI onglets téléphone, tests, APK, workflow GitHub Actions préparé.
