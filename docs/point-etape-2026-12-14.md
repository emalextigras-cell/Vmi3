# Point d'étape Vmi3 — 14 décembre 2026

Bilan demandé par Alexis : relire le fil, les objectifs et les idées, mettre de
l'ordre, puis décider ce qui se publie. Décision déléguée à Blob.

## Où on en est

Vmi3 est une application Android native (et web) qui lit la VMI Purevent
d'Alexis en Bluetooth, télécharge son historique, l'analyse et le surveille.
Elle se met à jour elle-même depuis GitHub, données conservées.

- **Build publié avant ce bilan : 120** (0.6.0), installé par Alexis,
  historique de 824 relevés intact, sauvegarde manuelle faite et vérifiée
  le 14/12 (824 lignes, 1 240 relevés importés, 2 archives sources).
- **302 tests verts**, typecheck strict, lint propre, build OK.

## Ce qui est terminé et validé physiquement

1. **Connexion native fiable** : contourne le blocage Web Bluetooth du
   Pixel 9 Pro XL ; connexion en ~3 s, reconnexion immédiate, mise à
   l'heure à chaque connexion, sessions longues sans watchdog parasite.
2. **Historique complet** : traversée du tampon (824 emplacements),
   drainage du flood résiduel, arrêt rapide seulement quand c'est sûr,
   stockage durable IndexedDB, aucune donnée reçue perdue (lignes brutes
   complètes, imports archivés tels quels).
3. **Dates d'horloge fausse** : reconstruction du jour par compteur avec
   ancrage robuste (vote sur repères, épisodes, remise à zéro détectée),
   relevés futurs conservés, comptés et expliqués, jamais masqués en
   silence, heure reconstruite étiquetée approximative.
4. **Accueil coup d'œil de 10 secondes** : températures et humidités
   relative et absolue intérieur/extérieur, différences, verdict en une
   phrase ; réglages dans une section à part, essentiels visibles,
   détails repliés.
5. **Analyses honnêtes** : graphiques sans placeholders dessinés, heures
   favorables à l'assèchement chiffrées, lecture d'heure précise au
   doigt, santé moteur PWM/régime/pression à débit constant, alertes si
   un code habituel change (Panne en tête).
6. **Données comprises** : sur 31 colonnes qui varient chez Alexis, 24
   utilisées ; état filtre (compteur en jours), taux de préchauffage et
   absence assistant établis par corrélation ; les codes non documentés
   restent affichés bruts, surveillés, jamais interprétés.

## Décision de publication du 14/12

Le lot local `38ad829` (« lire et comprendre » : absence assistant,
TRMN supposée étiquetée, version logicielle, journal du décalage
d'horloge à chaque téléchargement, couverture rapport/diagnostic IA
plafonnée à maintenant) est **publié**, parce que :

- il répond à la demande explicite d'Alexis (« continue à lire et à
  comprendre ») ;
- il est borné, en lecture seule, aucune écriture dans la VMI ;
- il est vérifié (302/302 tests) et cohérent avec les règles convenues :
  simplicité, données de base préservées, réglages à part, signaler ce
  qui n'est pas utilisé ou pas compris.

## Ce qui reste ouvert, dans l'ordre proposé

1. **Fiabilité native au quotidien** (sous-objectif actif) : confirmer
   dans la durée cycles de reconnexion, sessions longues, transferts.
   Rien à construire, c'est de l'usage réel.
2. **Décalage d'horloge historique** : le journal publié ce jour
   accumulera les mesures à chaque téléchargement ; trancher constance
   ou variation après quelques transferts, corriger seulement si c'est
   mesurable de façon stable.
3. **Filtre** : indice figé à 90 %, compteur à 206 jours ; inspection
   physique par Alexis, puis la tendance PWM dira l'effet du changement.

## Ce qui est différé, et pourquoi

- **Thermique et météo** (sous-objectif créé, non lancé) : détection des
  chauffes, inertie, prévision au réveil, module météo. Attend le feu
  vert explicite d'Alexis ; l'analyse ponctuelle de ses données est déjà
  faite.
- **Commandes manuelles / réglages installateur en écriture** : hors
  périmètre par décision d'Alexis. Lecture et compréhension seulement.
- **Relais Bluetooth (maison en pierre)** : la télécommande du salon ne
  peut pas servir de répéteur ; un relais ESP32 près du caisson serait
  la solution propre, mais c'est un chantier à part, à décider.
- **Idées non autorisées** : conseiller de réglages, journal
  d'événements, rapport mensuel, deuxième sonde, diagnostic bayésien.
  Aucune ne part sans demande et contrôle de complexité.

## Règles qui tiennent l'ensemble

- Versions complètes, vérifiées, regroupées ; pas une installation par
  modification.
- Chaque ajout sert au quotidien et reste compréhensible ; Blob retient
  Alexis si ça devient trop compliqué.
- Vmi2 intacte, référence en lecture seule, reprise seulement après
  examen.
- Aucune écriture de réglage dans la VMI ; seules écritures Bluetooth :
  demandes de lecture, mise à l'heure, téléchargement d'historique.
- Signaler explicitement ce qui est présent mais pas utilisé ou pas
  compris.
