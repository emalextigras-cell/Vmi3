# Vmi3 — index interne de reprise, à lire d'abord

Statut : carte de reprise interne pour Alexis et Blob, pas une
documentation publique ni contributeur. Ne pas publier tel quel sans
décision explicite, expurgation et relecture humaine des données
personnelles, habitudes, dates et décisions internes.

Conseil seulement, aucun pilotage : lecture et compréhension d'une VMI Ventilairsec Purevent, Alexis choisit le mode.
État daté à lire d'abord : docs/etat-2026-12-28.md (historique). Mise à jour 02/01/2027 : journal en service depuis le 01/01/2027 (build 164), observation gelée jusqu'au 31/03/2027, workflow APK en déclenchement manuel seul, lots 4 à 6 en attente de décision.

Lecteur visé : Alexis Malgras, propriétaire de la VMI, ou Blob, son
assistant, ayant tout oublié, en mars 2027 ou 2028.
Index stable, état daté séparé : docs/etat-2026-12-28.md

## Glossaire
- Mode 2 : régime de ventilation conseillé quand il assèche vraiment.
- Franche : fenêtre annoncée avec marge claire, pas limite.
- Limite : fenêtre dans le bruit, marge juste.
- ΔHA : humidité absolue salon moins air entrant, g/m³.
- P1 : air entrant avant préchauffage, référence ΔHA et garde-fou froid. P0 : air livré après préchauffage, référence coût thermique. Étiquettes documentées, cohérentes avec l'observation, non confirmées directement sur firmware 6.4.2.
- Stock : humidité lente des murs et matériaux.
- Placeholder : valeur de remplacement, pas une mesure.
- Verdict : décision du code déterministe, pas du modèle.
- Confirmation : a posteriori, sur l'historique téléchargé le lendemain, au relevé le plus proche du début du créneau, à ±30 minutes ; sinon mesure absente.
- Pause : une heure en mode 1 après fenêtre mode 2.
- Mode dégradé : journal visible mais incomplet, dit explicitement.
- Export Données : fichiers ouverts par Alexis, ouvrir enregistrer partager distincts.
- Annonce de référence : dernière exécution au moins 3 h avant créneau ; délai de 3 h codé en local, à confirmer au gel du 05/01/2027.
- Nuits douces : hors hiver, non validées.
- Point de gel : commit daté avant première ligne journal.
- État courant : phase mode1, mode2 ou pause du moteur.
- Critère stock : règle figée a107124, voir fichier règle, non paraphrasée ici.
- Stock haut/bas : catégories définies par critère figé, voir fichier règle.
- Hors couverture : catégorie définie par critère figé, voir fichier règle.
- Population décisive : créneaux comptés par critère figé, voir fichier règle.
- Fenêtre manquée : fenêtre réalisée sans annonce de référence, définition à geler 05/01.
- Repli historique : programme sans prévision fraîche, sur historique seul.
- Mode 3 : régime supérieur observé mai 2026 volume 200 m³, inconnu 337 m³.
- Tau : constante temps filtre stock, environ 19,5 h code stock-lent.ts.
- Lot 4 : Android/maintenance audit 20/12, fait local non publié.


## Sources de vérité
- En vigueur : règle mode 2 et section critère stock figé,
  docs/regle-mode2-2026-12-18.md
  Référence contenu critère : a107124, état figé final de la section
  critère, pas de tout le fichier. Étapes historiques : ca4146e,
  d6a8e16, 62d159d minimums remplacés.
  Vérification : git diff a107124 HEAD -- docs/regle-mode2-2026-12-18.md
  Cette commande compare tout le fichier, regarder seulement la
  section critère stock, les autres différences ne concernent pas
  le gel. Fichier vivant modifié en place, la date 2026-12-18 est
  la date de gel initial, pas un instantané par révision. Si la
  règle est copiée sous une autre date, mettre cet index à jour.
  Déplacement de la section critère dans son propre fichier envisagé
  avant le 15/01/2027, décision le 05/01/2027 avec le branchement
  journal, voir le commit de déplacement si fait, texte identique
  caractère pour caractère exigé. Ne pas paraphraser le critère ici.
- En vigueur : données VMI, docs/audit-donnees-vmi-2026-12-14.md
- En vigueur : isolation processus, docs/audit-isolation-flood-2026-12-15.md
- En vigueur : points restants, docs/audit-points-restants-2026-12-17.md
- En vigueur : audit du 20/12/2026, docs/audit-2026-12-20.md, lots données, états faux, usage quotidien, Android/maintenance ; lot 1 publié build 158, lot 2 publié build 159 essai complet en attente retour Alexis, lots 3 et 4 faits en local non publiés
- Historique remplacé : proposition workflow APK, docs/workflow-apk-github-actions.md ; chaîne réelle en vigueur dans .github/workflows/apk.yml, déclenchement manuel seul depuis le 02/01/2027, contrôles avant publication. Dependabot mensuel npm et GitHub Actions confirmé dans le dépôt local, fiche docs/permissions-ci-et-dependances.md
- En vigueur : permissions, docs/permissions-ci-et-dependances.md
- En vigueur : README.md, présentation
- Historique : navigation 4 onglets, docs/navigation-4-onglets-inventaire.md, utile
- Historique : inventaire Vmi2, docs/inventaire-ecart-vmi2-vmi3.md
- Historique : BTSnoop, docs/btsnoop-vmiplus-analyse.md
- Historique : audit complet, docs/audit-complet-2026-12-13.md
- Historique : audit UX, docs/audit-ux-2026-12-13.md
- Historique : nettoyage historique séparé,
  docs/audit-nettoyage-historique-separe-2026-12-15.md,
  décision historique manuel séparé reprise dans état daté
- Remplacé : point étape, docs/point-etape-2026-12-14.md,
  remplacé par docs/etat-2026-12-28.md

## Base du gel des seuils réglables
- Vérifiée par capture d'Alexis le 19/12/2026 à 21 h 04 :
  minOutdoorTempC = 5 °C, minSalonTempC = 19 °C, valeurs par défaut.
  Entrées dérivées : air entrant/P1 au moins 6 °C, salon au moins
  19,5 °C. Autres réglages vus sur la même capture : alerte HR salon
  65 %, avertissement entrant saturé 95 %, mode 3 hypothétique 2,5 g/m³.
  Ne pas changer ces seuils pendant l'observation ; toute décision datée doit précéder le début du journal ; le journal devra enregistrer les seuils
  et la version/build de l'application dans chaque ligne, amendement
  à décider le 05/01/2027 avant la première ligne.

## Refactor graphiques du 19/12/2026, bilan publié build 157, code présent dépôt local, publication code non vérifiable depuis dépôt local
- Fonction pure conditionsEntreeInstantaneesRemplies dans
  src/domain/mode2-rule.ts : expose les blocages d'entrée existants,
  hors pause et état courant, sans réécrire la règle. Graphique
  ΔHA/température vert seulement si toutes les conditions
  instantanées sont remplies, seuils lus dans la même source stockée
  que le planificateur, compteur X sur N, plancher +1 nommé.
  Graphique ΔHA/HR : lignes 45 % sortie et 50 % entrée. Autres
  graphiques intacts.
- Preuve avant/après sur export analytique 30 jours d'Alexis :
  830 points, saison absente de l'export donc nuit bloquée par
  prudence, verdicts evaluateMode2 avant et après identiques,
  hash ba3333193a1b7eaee7fbd795f82b0140885cffd13f5e87ace230da9672f53709,
  41 entrées, 0 écart fonction graphique/moteur. Cas synthétiques
  bornes exactes, nuit 21 h 59/22 h 00/5 h 59/6 h 00, saisons et
  entrant froid dans src/domain/mode2-rule.test.ts. Tests 401/401 alors, sortie non conservée,
  typecheck, lint et build propres le 19/12/2026. Bilan publié le 19/12/2026 au soir, commit d11b123, build 157.

## Graphiques de corrélation, suite envisagée le 19/12/2026 au soir
- Pondération par la durée jugée pas vraiment utile, ne pas la
  faire : sur l'export 30 jours alors, fichier non cité, corrélation ΔHA/température
  0,562 en comptant les relevés contre 0,556 pondérée par la
  durée, forme et conclusion inchangées. Seule différence visible,
  le compteur vert : 41 relevés sur 830, soit 4,9 % des relevés,
  contre environ 28 heures, soit 4,0 % du temps couvert, trous
  plafonnés à 2 h. Si le texte est retouché dans un lot groupé,
  ajouter simplement « environ 28 heures » à côté des relevés,
  sans pondérer visuellement la taille des points. Les rejeux qui
  servent à décider sont déjà pondérés par la durée.
- Candidat seulement, rien d'autorisé ni touché dans l'application :
  distinguer chauffe, stable et refroidissement sur les
  corrélations, par forme ou contour, ou graphique séparé, sans
  écraser le vert actuel qui signifie conditions d'entrée remplies.
  Sur l'export 30 jours, chauffe d'au moins 2 °C en 3 h : environ
  4 points d'HR en moins et 1,1 g/m³ d'HA salon en plus, en
  médiane ; refroidissement d'au moins 2 °C en 3 h : environ
  3 points d'HR en plus et 1,0 g/m³ d'HA en moins. À environ
  20 °C, ΔHA médian environ 1,08 g/m³ en chauffe contre
  0,71 g/m³ en refroidissement, heure et air entrant pouvant
  expliquer une partie de l'écart. HA salon suit l'HA entrante,
  corrélation environ 0,60 ; température salon suit faiblement la
  température entrante, environ 0,24. Essai hors application :
  workspace/vmi3-analysis/trajectoire-thermique-correlation.png

## Export CSV et journal, points à décider le 05/01/2027
- Prévisions de l'époque non archivées : le programme récupère
  Open-Meteo à l'ouverture, sans cache persistant ni archive.
  Rejouer le planificateur sans fuite et isoler l'apport du stock
  demandera, dans chaque ligne de journal, source et heure de
  récupération météo, température/HR/HA prévues pour le créneau,
  profil salon médian et température de décision, nombre de relevés
  du profil, code saison, seuils et version/build. Cela ne change
  pas la population décisive franches du critère figé. Les heures
  non annoncées resteront hors journal sauf décision séparée, donc
  faux négatifs et effet du stock sur le silence non mesurés.
- Annonces et verdicts absents du CSV analytique, qui contient les
  mesures réalisées : rôle du journal par créneau, pas encore
  branché, exports JSON/CSV déjà dans le cœur local du 22/12, branchement en janvier.
- État du poêle absent : ni allumé/éteint, ni bûches/granulés, ni
  puissance. La température salon le reflète indirectement.
  Aucune décision de contact sec thermostat retrouvée dans les
  notes au 19/12/2026 ; ne pas le traiter comme prévu sans décision
  d'Alexis. Un contact sec dirait au mieux une demande, pas le
  combustible ni la puissance réelle, surtout en bûches manuelles.
- Dictionnaire des colonnes : absent avant build 157, publié build 157, colonnes saison et epoch ajoutées, 36 colonnes schéma CSV version 2 vérifié code reports.ts,
  evenement codes 0, 1, 13, 20, 33, 35 sans signification établie,
  cons_dp_brut, trmn_C_brut_moyenne_longue_supposee,
  assistant_attenuation_brute_supposee et HA constructeur non
  utilisées à définir comme inconnues/supposées, pas interprétées.
  Code saison publié build 157. Dictionnaire compagnon exporté, fuseau du téléphone pour export analytique, Europe/Paris explicite pour journal, unités, sources,
  calculs, exclusions qualité, extérieur égal P1, débit nominal,
  indice filtre non confirmé, codes inconnus explicitement inconnus.

### Limite d’âge du programme et confirmé a posteriori, proposition 20/12/2026
- Programme, correction lot 2 publiée le 20/12/2026, commit
  `e6d6c2a74071cbda961644a6b383e1bb3b240272`, build 159,
  11 fichiers de code : fenêtre de médiane salon récente inchangée,
  6 h de relevés terminée au dernier relevé disponible ; âge maximal
  de ce dernier relevé 26 h exactement, un peu au-dessus du rythme de
  synchronisation quotidien. Affichage : « calculé sur des relevés
  d’il y a X h ». Cette limite de 26 h décide quand une annonce du
  programme existe, donc elle fait partie de la définition de
  « annoncé ». Elle est à figer le 05/01/2027 avec le reste du point
  de gel mesure ; hash du commit du lot 2 :
  `e6d6c2a74071cbda961644a6b383e1bb3b240272`. Essai téléphone en
  attente : synchronisation le matin, ouverture le soir, plus verdict
  indisponible demandant une synchronisation.
- **Formulation validée le 26/12/2026** — « confirmé » a posteriori :
  après téléchargement de l’historique VMI le lendemain, évaluer les
  conditions d’entrée sur le relevé le plus proche de l’heure de
  démarrage du créneau, tolérance ±30 minutes ; sinon catégorie
  « mesure absente ». Le mode relevé dans l’historique sert pour la
  pause et l’état courant. Le verdict en direct reste une aide à
  l’usage, pas la mesure du critère. Seul le délai minimal de 3 h
  reste à confirmer au gel du 05/01/2027.
- **Proposition, décision le 5 janvier** — catégories à part, hors du
  taux de confirmation : mesure absente, placeholder, verdict
  indisponible, repli historique. Elles sont comptées séparément et
  ne confirment ni n’infirment en silence.
- **Proposition, décision le 5 janvier** — tout ce qui touche à la
  mesure part en un seul commit daté avant la première ligne de
  journal : définition « confirmé » a posteriori ci-dessus, seuils et
  version/build enregistrés dans chaque ligne, fichier de prévisions
  archivées ou instantanés d’exécution, et dictionnaire. Un seul
  point de gel ; l’observation ne démarre pas avant mi-janvier 2027.
  Ce brouillon ne modifie ni le critère figé ni
  docs/regle-mode2-2026-12-18.md.

- **Proposition, décision le 5 janvier** — journaliser le chemin de
  calcul de chaque annonce : âge du dernier relevé à l'annonce,
  chemin `base-recente` si cet âge est ≤ 6 h, chemin
  `profil-horaire-seul` s'il est > 6 h et ≤ 26 h, plus âge du stock
  et horodatage du dernier relevé ayant servi au stock. Les deux
  chemins ne produisent pas la même population de créneaux ; un stock
  calculé jusqu'à un relevé vieux de 14 h n'a pas la même valeur
  qu'un stock frais. Champs à ajouter par l'amendement daté avant la
  première ligne, pas branchés au 20/12/2026.
- **Proposition, décision le 5 janvier** — annonce de référence :
  pas une ligne par recalcul chaque minute. Instantané d'exécution
  dédupliqué seulement quand les entrées changent réellement :
  nouvelle prévision récupérée à l'ouverture, nouvelle
  synchronisation ou nouvel historique, changement de seuils. Le
  journal décisif garde une ligne par créneau, référençant la
  dernière exécution distincte avant le début du créneau.
  Alternative à trancher : référence limitée à la dernière
  synchronisation précédant le créneau, avec la prévision récupérée
  à ce moment. Différence : une ouverture ultérieure peut récupérer
  une prévision fraîche et changer l'annonce effectivement vue par
  Alexis sans nouvelle synchronisation ; limiter la référence à la
  synchronisation peut donc journaliser une annonce différente de
  celle qui a guidé son geste. Alexis est d’accord le 20/12/2026
  avec l’instantané dédupliqué quand les entrées changent ; le
  délai minimal 3 h codé en local, à confirmer au gel 05/01 sans changer la définition.

### Instantanés d'exécution du planificateur, proposition 19/12/2026
- Fichier séparé du journal décisif, une ligne par exécution
  distincte du planificateur, y compris sans annonce, dédupliquée
  par empreinte des entrées : pas une ligne par rendu d'écran.
  Champs proposés : identifiant d'exécution, heure d'exécution,
  source météo et heure de récupération, prévisions horaires
  température/HR/HA, profil salon horaire médian et température de
  décision, nombre de relevés du profil, dernier relevé disponible
  et nombre de relevés vus par le planificateur, code saison,
  seuils, stock absolu et relatif, version/build application,
  hash règle, fenêtres annoncées et blocages. Les conditions
  réalisées viennent ensuite de l'historique VMI.
- **À figer au gel du 05/01/2027, avant première ligne** : bloqueurs
  par ligne de créneau, en catégories stables, avec résultat
  explicite et dénominateurs, jamais seulement en texte libre au
  niveau exécution. Champs non reconstructibles à enregistrer à
  l'annonce : nom explicite de la source météo, heure de
  récupération, température, HR et humidité absolue prévues dehors
  et au salon en valeurs propres, profil salon médian de l'heure,
  température de décision, nombre de relevés de cette heure précise,
  code saison et empreinte du fichier règle. Sans ces champs, la
  carte de confiance et le bloqueur principal ne seront pas fiables.
- La liste de champs du journal par créneau est identique de
  d6a8e16 à a107124 ; la correction ultérieure porte sur la
  population décisive. Lier proprement le journal à l'exécution
  par identifiant ajoute un champ au journal : amendement daté
  avant la première ligne, plus propre qu'un lien fragile par
  horodatages. Le fichier séparé préserve le contenu décisif,
  pas l'absence totale d'amendement.
- Annonce de référence : dernière exécution au moins 3 h avant début, remplace première franche ou dernière avant démarrage ; délai de 3 h à confirmer au gel. Reste à geler 05/01 : définition exacte fenêtre manquée réalisée, pause et état courant compris.
- Dictionnaire compagnon préparé puis publié le 19/12/2026 au
  soir, commit d11b123, build 157 : export ZIP contenant vmi-analytique.csv et
  vmi-analytique-dictionnaire.md, schéma CSV version 2, version et
  build d'application dans le dictionnaire, fuseau, unités,
  sources, calculs, qualité, codes evenement explicitement
  inconnus. Colonnes saison_code_brut et horodatage_epoch_ms
  ajoutées en fin de ligne. Tests 402/402 alors, sortie non conservée, ZIP relu par Python.

## Décisions du 05/01/2027, liste consolidée
Point de gel mesure à trancher en une fois, avant la première ligne
de journal. Alexis est d’accord le 20/12/2026 pour un instantané
d’exécution dédupliqué quand les entrées changent : nouvelle
prévision récupérée à l’ouverture, nouvelle synchronisation ou
nouvel historique, changement de seuils. Pas une ligne par recalcul
chaque minute.

1. Définition de « confirmé » a posteriori : conditions d’entrée
   évaluées dans l’historique téléchargé le lendemain, sur le
   relevé le plus proche de l’heure de démarrage du créneau à
   ±30 minutes ; sinon « mesure absente ». Catégories hors taux,
   comptées à part : mesure absente, placeholder, verdict
   indisponible, repli historique.
2. Annonce de référence et délai minimal 3 h codé en local, à confirmer au gel :
   pour la population décisive, dernière exécution distincte au
   moins 3 h avant le début du créneau ; toutes les exécutions sont
   journalisées et le délai d’annonce est enregistré. Les exécutions
   à moins de 3 h du début relèvent d’une analyse secondaire, car
   elles sont proches d’un verdict plutôt que d’une prévision et
   gonfleraient le taux de confirmation. Risque explicite : ce délai
   peut réduire encore le nombre de franches décisives.
   Usage indiqué par Alexis le 20/12/2026 : deux ouvertures
   régulières dans des fourchettes, le matin entre 7 h et 9 h et
   le soir entre 18 h et 20 h, pas d’heures fixes imposées.
   L’heure réelle de chaque exécution est journalisée, et la
   référence est la dernière exécution distincte au moins 3 h
   avant le début du créneau, selon cette heure réelle. Ainsi,
   si l’ouverture du matin est tardive, les créneaux commençant
   avant environ 12 h peuvent avoir pour référence l’exécution
   de la veille au soir ; les créneaux plus tardifs renvoient en
   général à l’exécution du matin. Avec une ouverture du soir
   entre 18 h et 20 h, les créneaux du soir proches renvoient à
   l’exécution du matin, tandis que les créneaux du lendemain
   matin renvoient à l’exécution du soir. « Sans annonce de
   référence » ne concernerait guère que les jours où une
   ouverture est sautée, catégorie alors rare. Usage à confirmer au gel : garder ces deux ouvertures régulières dans leurs
   fourchettes pendant l’observation et ne pas ouvrir davantage
   pour « mieux observer », car cela changerait les conditions
   normales d’usage que le critère est censé mesurer.
   Deux conséquences à journaliser et analyser : l’exécution du
   matin passe en général par `base-recente`, celle du soir par
   `profil-horaire-seul`, avec un âge du dernier relevé variable
   selon les heures réelles de synchronisation et d’ouverture,
   donc les deux populations n’ont pas la même qualité ;
   journaliser chemin de calcul, délai d’annonce et âge du
   dernier relevé, présenter les résultats par chemin de calcul,
   ou au moins vérifier qu’ils vont dans le même sens. Le délai
   d’annonce varie selon le créneau et l’heure réelle
   d’ouverture ; regarder au minimum deux tranches, moins de 6 h
   et 6 h ou plus, car un délai court rapproche l’annonce d’un
   verdict.
3. Champs du journal : seuils en vigueur et version/build dans
   chaque ligne, âge du dernier relevé à l’annonce, chemin de calcul
   `base-recente` (≤ 6 h) ou `profil-horaire-seul` (6–26 h), délai
   d’annonce avant le début du créneau, âge du stock et horodatage
   du dernier relevé ayant servi au stock. Horodatage journal : Europe/Paris avec décalage UTC explicite, décidé le 26/12/2026, codé en local : chaque horodatage du journal et des
   instantanés en ISO avec décalage UTC explicite, par exemple
   `+01:00` puis `+02:00`, et en epoch ms si possible ; fuseau
   Europe/Paris nommé dans le dictionnaire. La bascule à l’heure
   d’été du 28/03/2027 tombe trois jours avant l’échéance du
   28/03/2027 heure été, 31/03/2027. Deux régimes de temps à écrire dans le dictionnaire
   et à appliquer sans les mélanger : (a) les durées — délai
   minimal de 3 h, âge maximal de 26 h, fraîcheur de 15 minutes,
   plafond de fenêtre de 4 h et pause de 1 h — se calculent par
   différences d’epoch UTC et sont insensibles au changement
   d’heure ; (b) le blocage de nuit 22 h–6 h et le profil par
   heure du jour sont définis en heure locale et se calculent en
   convertissant l’instant en Europe/Paris avec la base de
   fuseaux IANA, jamais avec un décalage fixe, sinon après le
   28/03/2027 la nuit bloquée glisserait d’une heure par rapport
   aux habitudes. L’heure locale affichée est journalisée
   séparément de l’epoch qui fait foi pour les durées.
   Doute restant sur l’horloge VMI : `horodatage_epoch_ms` d’un
   relevé reconstruit hérite de l’heure interne de la VMI, dont la
   date observée fausse 2018, preuve non conservée index, et on ne sait pas si cette horloge
   suit l’heure d’été ; le CSV seul ne permet pas de le vérifier.
   Après le 28/03/2027, contrôler que le cycle journalier de la
   température extérieure ne se décale pas d’une heure d’un jour à
   l’autre. Le journal de décalage existant enregistre déjà, à
   chaque téléchargement d’historique, l’heure réelle de réception
   de la première ligne datée, sa date brute et l’écart d’heure du
   jour, sans correction appliquée ; vérifier le 05/01/2027 s’il
   suffit, ou s’il faut en plus journaliser à chaque
   synchronisation l’écart entre l’heure courante de la VMI, si le
   protocole Bluetooth la donne, et celle du téléphone.
   Nuance pour cette vérification après le 28/03/2027 : si
   l’écart est calculé à partir de l’horodatage du dernier relevé
   reçu, il inclut l’âge de ce relevé, qui peut valoir plusieurs
   heures ; sa valeur absolue n’est donc pas interprétable. Ce
   qu’il faut regarder, c’est un saut d’environ une heure entre
   deux synchronisations consécutives. Seuil d’alerte proposé,
   à fixer d’avance et à décider le 05/01/2027 : saut de
   45 minutes ou plus entre deux synchronisations consécutives.
   Un tel saut peut venir de l’horloge de la VMI ou de la
   reconstruction des dates ; le CSV seul ne permet pas de
   trancher entre les deux.
4. Fichier de prévisions séparé du journal décisif : instantanés
   d’exécution dédupliqués quand les entrées changent, y compris
   sans annonce, liés au journal par identifiant d’exécution.
   Prévisions Open-Meteo demandées avec un fuseau explicite ou en
   UTC, jointures sur l’epoch. État vérifié le 20/12/2026 : la
   requête demande déjà `timezone=Europe/Paris` et les heures
   civiles reçues sont converties en epoch via la base de fuseaux
   IANA ; à revérifier au branchement, notamment autour de la
   bascule du 28/03/2027.
5. Déplacement éventuel de la section critère stock dans son propre
   fichier, avant branchement du journal, texte identique caractère
   pour caractère contre a107124 ; feu vert séparé d’Alexis requis.
6. Dictionnaire compagnon et code saison dans l’export : déjà
   publiés pour le CSV analytique au build 157 (schéma v2,
   `saison_code_brut`, `horodatage_epoch_ms`, dictionnaire disant
   le fuseau du téléphone) ; vérifier le 05/01/2027 accompagnement dictionnaire journal, fuseau Europe/Paris déjà codé local, et les instantanés, notamment le
   fuseau Europe/Paris, les décalages UTC `+01:00` / `+02:00`, la
   bascule du 28/03/2027 et les deux régimes de temps du point 3 :
   durées en différences d’epoch UTC, nuit et profil horaire en
   heure locale Europe/Paris via la base de fuseaux IANA.
7. Limite d’âge du programme de 26 h comme partie de la définition
   de « annoncé », commit du lot 2 publié le 20/12/2026 :
   `e6d6c2a74071cbda961644a6b383e1bb3b240272`, build 159.
8. Un seul commit daté, avant la première ligne de journal, pour
   tout ce qui touche à la mesure ci-dessus. Aucun de ces points ne
   modifie le critère figé a107124 par lui-même.
9. Définition P0/P1 à figer au gel : P1 air entrant avant préchauffage
   (référence ΔHA et garde-fou froid, inchangé), P0 air livré après
   préchauffage (coût thermique) ; étiquettes documentées, non
   confirmées directement sur firmware 6.4.2, niveau de preuve écrit
   dans le dictionnaire du journal. Journaliser P0, P1 et taux de
   préchauffage copiés du relevé de confirmation, comme le cœur local
   le prévoit, sans déplacer le garde-fou de P1 vers P0 : P0 plafonné
   par le préchauffage masquerait un air extérieur très froid.

Nuances du rejeu du 20/12/2026, script et fichier résultats non conservés dans dépôt, à ne pas surinterpréter : en repli
historique sans Open-Meteo, synchronisation simulée à 7 h et annonce
à 19 h sur 30 jours, la nouvelle logique annonce 21 fenêtres dont
8 franches sur 7 jours, contre 0 pour l’ancienne borne de 6 h. Les
jours de franches du scénario du soir sont surtout les 26–27/11/2026
puis les 16–20/12/2026, pas surtout la semaine humide du
19–24/11/2026. Avec Open-Meteo réel, les franches seront
différentes. Ce rejeu 7 h / 19 h tombe dans les fourchettes
d’ouverture indiquées par Alexis, 7–9 h et 18–20 h : compter
environ 8 franches sur 30 jours au rejeu cité, marge fragile,
perte due règle 3 h non calculée dans rejeu cité, heure réelle journalisée. Extrapoler ce rythme à environ 20
franches sur 75 jours (15/01–31/03/2027) reste fragile.

Renvoi critère figé sans paraphrase : docs/regle-mode2-2026-12-18.md section critère a107124. Chiffre 32 % : rejeu décembre non conservé, indéterminé.

## Dates clés
- 05/01/2027 : décision déplacement critère puis branchement journal.
- 15/01/2027 : journal en service au plus tard, sinon première
  échéance saute, cible hiver 2027-2028. « En service » veut dire
  build installé sur le téléphone, première ligne écrite, relue
  après redémarrage de l'application et présente dans l'export.
- 31/03/2027 : décision stock si minimums, sinon insuffisant.
- 31/03/2028 : échéance finale repli, abandon sans promotion si
  minimums toujours non atteints.


États datés 20 et 22/12 : voir docs/etat-2026-12-25.md.
