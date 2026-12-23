# Vmi3 — index et état au 19/12/2026, local non publié

## Fichiers qui font foi
- Règle mode 2 et critère stock figé : docs/regle-mode2-2026-12-18.md
- Données VMI : docs/audit-donnees-vmi-2026-12-14.md
- Isolation processus : docs/audit-isolation-flood-2026-12-15.md
- Points restants audits : docs/audit-points-restants-2026-12-17.md
- Workflow APK : docs/workflow-apk-github-actions.md
- Permissions et dépendances : docs/permissions-ci-et-dependances.md

## État au 19/12/2026
- Application native Android et web, lecture et conseil seulement,
  aucune commande automatique, aucun réglage installateur en écriture.
- Historique manuel séparé, drainage jusqu'au silence, plafond 10 min.
- Programme mode 2 : entrée salon >=19,5 °C, humidité >=50 %, ΔHA >=
  max(1,0 ; 0,09 x écart température), extérieur >=6 °C hiver, nuit
  22 h-6 h bloquée hiver, fenêtre 4 h max, pause 1 h, sortie humidité
  <=45 %, salon <19 °C, ΔHA sous seuil sortie, nuit bloquante.
- Modifications en observation, sans pouvoir bloquant : température
  prudente par dispersion, annonce limite dès 48 %, stock lent ~9 g/m³.
- Critère stock figé avant observation, échéance 31/03/2027, repli
  hiver suivant, journal en service avant 15/01/2027 sinon première
  échéance saute. Alerte 05/01/2027.
- Journal par créneau pas encore branché. Fonctions lecture/écriture
  stockage ajoutées le 19/12/2026, non appelées. Export journal à ajouter
  au branchement début janvier, CSV analytique insuffisant seul.
- Graphiques corrélation : ΔHA/température points verts humidité >=50 %,
  HA salon contre entrant droites ΔHA +1/-1, ΔHA/humidité salon.
  Relevés comptés un par un, pas pondérés par la durée.
- Piste température été/hiver doux notée, observation d'abord.
- Mode 3 jamais observé, débit inconnu, jamais extrapolé.
- Extérieur (Tempext, colonne 39) = température entrée d'air P1 :
  déjà 800/800 dans l'audit données du 14/12/2026, revérifié le
  19/12/2026 sur l'export analytique complet du 11/10 au 19/12/2026,
  2 006 relevés avec les deux valeurs, 2 006 égaux, 0 différent.
  Ce n'est donc pas une mesure indépendante : ne pas la traiter comme
  une deuxième preuve. Le champ brut reste conservé et exporté.
  Conséquence affichage : dans le graphique Températures, la courbe
  « Extérieur » recouvre exactement « Entrée d'air (P1 documentée) »
  quand les deux existent. Retrait de cette courbe en double proposé
  pour un prochain lot groupé, autres graphes intacts, non fait et
  non publié sans feu vert d'Alexis (observation d'Alexis le
  19/12/2026 : « Ext et p1 c'est pareil »).

## Reste ouvert
- Branchement journal, export journal, mode dégradé visible, sauvegarde
  avant, test fermeture-réouverture téléphone.
- Graphiques regroupés restants : modes en fond, température selon heure,
  stock en détail replié.
- Juger règle 50 % et stock au printemps humide, été en observation.
- Retrait courbe Extérieur en double noté le 19/12/2026 pour prochain lot
  groupé, autres graphes intacts, champ brut conservé et exporté.
