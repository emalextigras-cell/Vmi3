# Audit d'exhaustivité des données VMI dans Vmi3 — 14 décembre 2026

Question d'Alexis : « est-ce que toutes les données de la VMI sont comprises
et utilisées ? » Audit en lecture seule du code Vmi3 (build 117, commit
`7cf06b8`), croisé avec l'export réel du 13/12/2026 (800 lignes, en-tête
125 colonnes, 122 champs de données), l'analyse de la capture BTSnoop VMI+
(`docs/btsnoop-vmiplus-analyse.md`) et les références publiques documentées
dans Vmi2 (`docs/audit-references-publiques-vmi.md`, lecture seule).
Aucun code modifié, rien poussé.

## Verdict court

Non, pas toutes — et c'est en grande partie volontaire. Ce qui compte pour
l'usage d'Alexis est couvert : températures et humidités intérieur /
air entrant / sortie résistances, débit, vitesse, filtre, état et réglages
principaux, historique complet conservé en brut. Le reste se répartit en
trois catégories : des codes bruts affichés sans interprétation (sémantique
non documentée), des colonnes constantes ou vides sur son installation
(capteurs absents), et quelques données variables ignorées dont deux ou
trois mériteraient d'être comprises. Aucune donnée reçue n'est perdue :
l'historique BLE est stocké en lignes CSV brutes complètes et les fichiers
importés sont archivés tels quels ; ce qui n'est pas interprété aujourd'hui
reste donc récupérable demain.

En chiffres, sur les 122 champs de données de l'export réel :

- **24 colonnes mappées** dans le relevé normalisé (dont 22 valeurs
  numériques + date + provenance) ;
- **7 colonnes variables ignorées** par le mapping (détail §3) ;
- **33 colonnes constantes** sur son installation (réglages figés, blocs
  capteurs OFF, identité) ;
- **58 colonnes vides** (sondes P3–P7 et capteurs Capt1–9 absents).

Autrement dit : sur les 31 colonnes qui varient réellement chez Alexis,
24 sont utilisées, 7 ne le sont pas. Et sur les 24 utilisées, 6 sont des
codes rapportés bruts sans sémantique établie.

## 1. Sources de données

### 1.1 Polling live (registres lus)

Vmi3 lit trois registres toutes les ~12 s, comme VMI+ dans la capture :
`3` (état, trame `0x01`, 61 octets), `6` (télécommande/salon, trame
`0x02`), `7` (sondes filaires, trame `0x03`). S'y ajoutent la mise à
l'heure à la connexion (trame `0x1A`, accusé `0x23`) et la séquence
historique `0x2C` → `0x20` (compteur, trame `0x04`) → `0x22` (flood
`0x30`). Aucun autre registre n'est lu ; aucune commande de réglage n'est
envoyée (hors périmètre décidé par Alexis).

Registres documentés publiquement mais **jamais lus ni écrits** par Vmi3 :
surventilation `0x0B`, limite été `0x17`, vitesse `0x18`, boost `0x19`,
vacances `0x1A` (en écriture), débit fixe `0x1B`, consigne préchauffage
`0x1C`, marche préchauffage `0x2F` — ce sont les commandes manuelles,
écartées volontairement. Côté générique Urban (non prouvé sur Purevent) :
bypass, programme hebdomadaire, capteurs sans fil/CO₂/VOC, GTC/Modbus,
arrêt de transfert `0x21` — non lus, à raison sans preuve de compatibilité.

### 1.2 Trames live décodées

| Trame | Champs décodés | Affichés | Persistés | Confiance |
|---|---|---|---|---|
| `0x01` état (61 o.) | volume, jours de fonctionnement, compteur filtre, surventilation (logique inversée), code vitesse, consigne préchauffage, limite été, vacances (jours restants), boost, débit fixe, renouvellement → débit théorique calculé, préchauffage actif | Oui (Direct + Accueil réglages) | Non (session seulement) | Élevée : offsets vérifiés Purevent 6.4.002, recoupés capture |
| `0x02` salon | température, HR (slot type `0x03` vérifié) | Oui | Non | Élevée pour les valeurs ; « salon » = télécommande, étiquette supposée mais cohérente |
| `0x03` sondes | 2 emplacements : localisation, température, HR chacun | Oui (Sonde 1/2 ; la 2ᵉ sert d'air entrant dans l'Accueil) | Non | Moyenne : étiquettes P0/P1 supposées (voir §4) |
| `0x04` compteur | lignes annoncées (taille du tampon, 824) | Oui (progression) | Non | Moyenne : corrélation temporelle forte, sémantique exacte non spécifiée |
| `0x23` accusé | mise à l'heure confirmée | Oui (diagnostic) | Non | Élevée pour la mise à l'heure, non extrapolée |
| `0x30` historique | séquence, index de fragment, type de bloc, texte CSV | Progression | Oui, lignes brutes complètes | Élevée |
| `0x50` préparation | présence seulement | Journal | Non | Rôle inféré, contenu ignoré |
| Écho `0x10` sur canal commande | non décodé (`unknown`) | Non | Non | Fonction non documentée, observée dans la capture |

Points d'attention du décodage live :

- La trame d'état fait 61 octets ; Vmi3 en décode ~15 champs. Le reste des
  octets n'est pas interprété (dont l'octet 36, « préchauffage hydraulique »
  côté Urban, explicitement non décodé côté Purevent). La trame brute est
  conservée en mémoire (`rawFrame`) mais ni affichée ni persistée : si un
  champ inconnu bouge un jour, on ne le verra pas après coup.
- `maxTemperature` et `summerLimit` lisaient le même octet 38 ; seul
  `summerLimit` était affiché, l'autre était un doublon mort.
  Corrigé en local le 22/12/2026 : `maxTemperature` retiré, octet 43
  vacances affiché Oui/Non sans jours inventés, non publié.
- Les localisations des sondes (`firstLocation`/`secondLocation`) sont
  décodées mais jamais utilisées : l'application suppose que l'emplacement
  1 est la sortie résistances et le 2 l'entrée d'air, sans vérifier la
  localisation reçue (la référence générique signale `0x08` = emplacement
  vide ; Vmi2 le contrôlait, Vmi3 non). Sur l'installation d'Alexis les
  valeurs sont cohérentes, mais un emplacement vide ou permuté serait
  affiché comme une mesure.
- Les trames `0x02`/`0x03` peuvent contenir plus de capteurs côté générique
  (jusqu'à 10 sans fil, 5 filaires) ; Vmi3 ne lit que le premier slot
  salon et deux sondes. Cohérent avec la capture Purevent, mais un capteur
  supplémentaire ajouté un jour serait invisible.
- **Le direct n'est pas persisté** : aucune télémétrie live n'est stockée
  entre sessions (seule la dernière session reste affichable déconnecté).
  C'est un choix, pas un oubli — l'historique horaire de la VMI couvre
  l'essentiel — mais les variations entre deux relevés horaires (boost,
  douche, chauffe du poêle en direct) ne laissent aucune trace.

### 1.3 Historique CSV (122 champs)

Le relevé normalisé (`VmiRecord`) mappe 24 colonnes. Le reste de la ligne
n'est pas interprété, mais **la ligne brute complète est conservée**
(historique BLE en IndexedDB, export CSV intégral possible) et les fichiers
importés sont archivés byte-à-byte avec SHA-256. Il n'y a donc pas de perte
de données, seulement de l'interprétation différée.

Colonnes mappées et leur usage réel :

| Colonne(s) | Compris | Affiché | Analyses | Export analytique |
|---|---|---|---|---|
| Date (+ reconstruction horloge fausse) | Oui | Oui | Oui | Oui |
| Salon Data1/Data2 (117/118) | Oui, confirmé par Alexis le 02/12 | Oui | Oui (cœur hygrométrique) | Oui |
| P1 entrée d'air T/HR (43/44) | Supposé (voir §4) | Oui | Oui | Oui |
| P0 sortie résistances T/HR (40/41) | Supposé | Oui | Partiel (qualité, assistant) | Oui |
| Tempext (39) | Oui (= P1 temp. sur 800/800 lignes) | Non directement | Qualité seulement | Oui |
| Débit (23), Vitesse (22), mode (3) | Débit oui ; codes bruts | Oui | Oui (par mode, énergie estimée) | Oui |
| Tachy rpm (25), PWM (26), Pression moteur (19) | Valeurs oui, interprétation partielle | Réglages repliés | rpm par mode ; PWM/pression non analysés | rpm/PWM oui, pression non |
| Volume (2), Durée fonc. (11) | Oui | Réglages repliés | Reconstruction de dates | Non |
| Indice encrassement (21) | Non (figé à 90 %) | Brut, sans verdict | Assistant (rapporté brut) | Oui |
| Cons TMax (7) | Probable (limite été) | Oui | Non | Non |
| Event (1) | Non | Non | Non | Oui (brut) |
| Cons Res (4), Cons HydroR (5), Saison (12), État système (13), Panne (14) | Non | Brut étiqueté non documenté | Non | Non |

## 2. Données comprises et utilisées — le cœur est couvert

Températures et humidités des trois points de mesure, humidité absolue et
point de rosée calculés (Magnus, vérifié), écarts intérieur/entrant,
heures favorables à l'assèchement, débit et renouvellement, vitesse, état
des modes (boost, surventilation, vacances, débit fixe, préchauffage),
compteurs filtre et fonctionnement, qualité des données (placeholders
20 °C/50 %, pics, implausibles), historique complet avec dates
reconstruites. C'est l'essentiel de ce que la VMI sait dire sur la maison,
et c'est utilisé de façon honnête : seuils étiquetés heuristiques, codes
bruts étiquetés comme tels, aucune interprétation inventée.

## 3. Données présentes mais non utilisées ou non comprises

### 3.1 Variables ignorées (7 colonnes) — le vrai gisement

| Colonne | Observé chez Alexis | Valeur potentielle | Pour comprendre |
|---|---|---|---|
| `Etat filtre` (20) | 172–183, suit la durée de fonctionnement à ~13 jours près | Probablement le compteur filtre en jours, équivalent historique du champ live `filter` — permettrait l'historique du filtre, pas seulement l'indice figé | Corréler avec la valeur live au même instant ; un changement de filtre trancherait |
| `Cons Dp` (24) | 112 / 180 / 39 selon débit 121 / 151 / 74 | Consigne de pression différentielle probable : expliquerait débit, rpm et PWM, utile au diagnostic d'encrassement | Corrélation débit/pression/rpm sur l'existant ; doc publique |
| `% fonct` (28, groupe Résistance) | 0–13, nul au débit 151 | Taux de fonctionnement du préchauffage probable : chiffrerait l'énergie de préchauffage, aujourd'hui exclue des estimations | Corrélation avec température entrante et P0−P1 ; capture par temps froid |
| `Hum abs` P0/P1 (42/45) | Valeurs ~1,5 g/m³ sous l'HA Magnus recalculée | Humidité absolue calculée par la VMI : écart systématique inexpliqué, ne pas utiliser telle quelle | Identifier la convention (unité, formule, pression) avant tout usage |
| `TRMN (Deg)` (8) | 6,1–9,5 °C, 15 valeurs | Température moyenne inconnue (extérieure moyennée ?) : pourrait servir de référence climatique interne | Corrélation avec Tempext sur longue période |
| `att` Asst (120) | 46–52, variable | Atténuation radio de l'assistant probable : santé de la liaison sonde salon | Corrélation avec placeholders/absences salon |

Risque commun : interpréter sans preuve. Mais `Etat filtre`, `Cons Dp` et
`% fonct` résistance sont des candidats sérieux, vérifiables par
corrélation sur les données déjà stockées, sans nouvel essai matériel.

### 3.2 Constantes ignorées (33 colonnes)

Réglages et identité figés sur l'installation : `Tcu` (28), `Caisson`,
`Version Soft` 6.4.2, compteurs moteur/réseau (`Kmoteur`, `Jmoteur`,
`Kreseau`, `Jreseau` — probablement des coefficients de régulation),
`Offset Press` (10,2), `% fonct` HydroR et `Dcint` à 0, bloc bypass
complet (positions volet, consigne, état algo `TEXT`, type `INACTIF`),
sonde P2 OFF, blocs Capt1–9 OFF, identité assistant (`ASSIS/01`,
`042EF33A`, `Data3` 0000). Rien à en tirer au quotidien tant que ça ne
bouge pas ; en revanche, **si l'une de ces valeurs changeait** (bypass qui
s'active l'été, panne, nouveau capteur), l'application ne le signalerait
pas, car elle ne les lit pas. La version logicielle mériterait d'être
affichée dans le diagnostic : c'est gratuit et ça aide tout dépannage.

### 3.3 Vides (58 colonnes)

Sondes P3–P7 (dont `P7_PressionFiltre`, vide) et capteurs Capt1–9 :
matériel absent sur cette installation. Correctement ignorées. Si Alexis
ajoute un capteur un jour, il faudra brancher son bloc explicitement.

### 3.4 Codes mappés mais non compris (6)

`Cons Res` (4), `Cons HydroR` (0), `Saison` (1), `État système` (4),
`Panne` (0), `Event` (0/35/20/1/33/13) et, dans une moindre mesure,
`mode` (1/2, corrélé au débit 121/151 mais pas la vitesse manuelle) et
`Indice Encr` figé à 90 %. Ils sont stockés, affichés bruts pour la
plupart, jamais interprétés : c'est la bonne attitude. Le seul qui
compterait vraiment est `Panne` : le jour où il devient non nul,
l'application l'affichera en code brut replié, sans alerte. Même remarque
pour `Event`, dont les codes 35/20 accompagnent visiblement les
changements de débit.

### 3.5 Métadonnées d'en-tête du transfert

Le flood historique commence par des blocs de métadonnées (identité
machine, dates d'installation/production, versions méca/élec/SW) que
Vmi3 écarte avant l'en-tête CSV, comme Vmi2. Non stockées, non affichées.
Valeur faible au quotidien, réelle en cas de SAV ou de changement de
firmware.

## 4. Sémantiques seulement supposées

| Hypothèse | Confiance | Base | Risque si fausse |
|---|---|---|---|
| P0 = sortie résistances, P1 = entrée d'air | Moyenne-élevée | Libellés de groupes de l'export VMI+ ; P1 = Tempext sur 800/800 ; P0 plus chaude par temps froid | Écarts d'assèchement attribués au mauvais point ; le ΔHA salon−entrant resterait juste si P1 est bien l'entrant |
| Salon = assistant ASSIS Data1/Data2 | Élevée | Confirmé par Alexis le 02/12/2026 ; profil thermique cohérent (chauffes du poêle) | Faible |
| Sonde live 1 = P0, sonde live 2 = P1 | Moyenne | Ordre des emplacements, cohérence des valeurs ; localisation non vérifiée dans le code | Accueil « extérieur » faux si emplacements permutés/vides |
| Température négative live = octet − 256 | Moyenne | Référence Purevent ; divergence −255 côté Urban, aucune capture sous zéro | Erreur de 1 °C sous zéro, sans conséquence pratique |
| Compteur filtre live en jours | Moyenne | Référence Purevent ; colonne `Etat filtre` historique compatible | Étiquette d'unité fausse sur une carte |
| Débit = renouvellement × volume / 1000 | Élevée comme convention, faible comme mesure | Référence Purevent ; c'est un débit théorique, pas mesuré | Surinterpréter les économies d'énergie estimées |
| Cons TMax = limite été | Moyenne-élevée | Même valeur 25 que l'octet live 38 | Faible |
| 824 = taille du tampon | Élevée | Transferts réels répétés, 799–800 lignes occupées | Faible depuis la correction des messages |
| Placeholders 20 °C/50 % = valeurs de remplacement | Élevée comme motif, cause inconnue | Motif exact répété, pics encadrés | Exclure une vraie mesure coïncidente, risque négligeable |

## 5. Recommandations bornées

À faire, par valeur décroissante, sans compliquer l'application :

1. **Alerte sur les codes qui changent** : si `Panne`, `État système`,
   bypass ou `Version Soft` s'écartent de leur valeur habituelle, le
   signaler dans l'Accueil en code brut. C'est le seul manque qui peut
   cacher un vrai problème. Effort faible, données déjà stockées ou dans
   la ligne brute.
2. **Comprendre `Etat filtre`, `Cons Dp`, `% fonct` résistance** par
   corrélation sur l'historique existant, puis les brancher seulement si
   la sémantique est établie. Gain : historique du filtre, énergie de
   préchauffage, diagnostic d'encrassement.
3. **Vérifier la localisation des sondes live** (`0x08` = vide) avant
   d'afficher une mesure, comme Vmi2. Effort très faible, évite un faux
   affichage le jour où un emplacement change.
4. **Afficher la version logicielle** (colonne 10 ou métadonnées) dans le
   diagnostic copié. Gratuit, utile à chaque dépannage.
5. **Conserver les métadonnées d'en-tête** du transfert (identité,
   versions) dans le stockage, affichées en Diagnostic. Effort faible.

À ne pas faire : brancher les blocs capteurs absents, interpréter les
codes non documentés, lire les registres génériques Urban sans preuve
Purevent, persister toute la télémétrie live « au cas où ». La simplicité
demandée par Alexis vaut aussi pour les données : mieux vaut 24 colonnes
comprises et honnêtes que 122 colonnes affichées sans sémantique.

## Conclusion

Sur ce qui varie et compte chez Alexis, Vmi3 comprend et utilise
l'essentiel : mesures des trois points, débit, modes, compteurs, historique
intégral conservé en brut. Il reste 7 colonnes variables ignorées dont
3 prometteuses, 6 codes bruts non interprétés dont `Panne` qui mériterait
une alerte de changement, des étiquettes de sondes supposées mais
cohérentes, et un direct non persisté assumé. Rien n'est perdu : tout est
stocké en brut et récupérable. Le prochain pas utile n'est pas « tout
brancher », c'est surveiller ce qui change et comprendre trois colonnes.

## Suite du 14/12/2026 — « Continue à lire et à comprendre »

Corrélations sur l'export réel du 14/12 (824 lignes), lecture seule,
aucune écriture VMI. Branché seulement ce qui est établi ou étiqueté.

### Établi

- **`att` assistant = 255 : absence de mesure.** 45 lignes à 255, et ce
  sont exactement les 45 placeholders salon 20 °C/50 %. Branché comme
  `assistantAbsent`, affiché en détails des réglages, exporté. Les
  autres valeurs (45–72) restent une atténuation supposée, brute.
- **Version logicielle** `6.4.2`, constante : affichée en détails.
- **Hum abs constructeur P0/P1** : corrélation > 0,999 avec l'humidité
  absolue Magnus recalculée, ratio médian ~0,80. Convention non
  établie : conservée et exportée étiquetée « non utilisée », jamais
  dans un calcul.

### Supposé, étiqueté comme tel

- **TRMN** : variation lente (16 valeurs, 6,1–9,5 °C), corrélée à
  l'extérieur (r ≈ 0,43) avec un retard de plusieurs jours : moyenne
  longue supposée, formule non établie. Affichée en détails et exportée
  avec cette étiquette.
- **Mode 2** : associé aux débits 151 m³/h en soirée (51 lignes) ;
  reste un code brut, pas la vitesse manuelle.
- **Cons Dp** : inchangé, consigne de pression supposée, non interprétée.

### Toujours inconnu, signalé explicitement

- **Cons Res (04), Cons HydroR (00), Saison (01), État système (04),
  Panne (00)** : constants sur les 824 lignes, aucune variation à
  corréler, aucune documentation publique trouvée. Affichés bruts,
  surveillés en changement, jamais interprétés.
- **Event** (00/35/20/01/33/13) : 35 fréquent et irrégulier, 20
  uniquement sur dates 2018, 01 autour du changement de vitesse,
  33 vers minuit/mode 2 — associations insuffisantes, signification
  non établie.
- **Constantes** : Tcu 28, Caisson 1, Kmoteur/Jmoteur/Kreseau/Jreseau,
  Offset Press 10,2, indice encrassement figé 90 %, bypass INACTIF,
  blocs capteurs absents. Rien à en tirer tant que ça ne bouge pas ;
  bypass et codes sont surveillés en changement.
- **Décalage d'horloge historique** : avance d'au moins ~94 min
  constatée, constance non prouvée. Journal persistant ajouté : à
  chaque téléchargement, heure réelle de réception de la première
  ligne + date brute + écart d'heure du jour, consultable en
  Diagnostic, aucune correction automatique.
- **Couverture rapport/diagnostic IA** : un horodatage reconstruit
  futur ne borne plus la couverture ; borne plafonnée à maintenant,
  horodatage brut conservé et signalé.
