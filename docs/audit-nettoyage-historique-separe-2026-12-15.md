# Nettoyage — historique séparé de la connexion (15/12/2026)

Décision Alexis : la connexion sert aux mesures directes et au verdict ;
le téléchargement d'historique est manuel, à part, dans Historique et
Données. Le flood résiduel du tampon occupe le canal commande et met
les mesures en pause : ce coût doit être choisi, pas subi à chaque
connexion ni à chaque reconnexion.

## Retiré (code mort après la décision)

- Effet UI de téléchargement automatique à chaque connexion.
- `src/ui/auto-download.ts` et son test (décision pure devenue sans objet).
- État `autoHistoryReadyAt` (session, snapshot, type) et journal
  `history.auto` : plus aucun consommateur.
- Textes « automatique à la connexion » (Historique, guide Accueil,
  commentaires régulation).
- Branches mortes de la fusion 4 onglets : prop `embedded` toujours
  vraie (Direct, Diagnostic), doublon « dernières valeurs connues »
  déconnecté déjà retiré de l'affichage, props `onGoDirect` /
  `onGoDonnees` jamais ou doublement câblées.
- Triple copie du message flood résiduel : une seule constante.

## Conservé volontairement (sécurité, pas du code mort)

- Premier polling borné avant mise à l'heure, et garde
  `initialPollPromise` : un clic historique manuel trop précoce attend
  la fin du premier polling au lieu de le suspendre.
- Isolation des registres de polling (état muet n'empêche pas salon et
  sondes), drainage résiduel jusqu’au silence (plafond de sécurité 10 min), état honnête « mesures directes en
  pause », reprise du polling après transfert.
- Segment borné, certification, partielles, « Tout retélécharger »,
  service de premier plan et verrou d'écran pendant le transfert
  manuel, progression et message lacunaire.
- Aucune écriture VMI nouvelle : ni StopCSV 0x21, ni recyclage de
  session automatisé. Écritures inchangées : polling lecture, mise à
  l'heure à la connexion, demandes historique seulement sur clic.

## Vérification

- Test nouveau : connexion seule, registres 3/6/7 et horloge, aucune
  trame historique 0x2C/0x20/0x22, historique `idle`, pas de journal
  `history.auto`.
- Test conservé adapté : clic manuel dès « connecté » attend le premier
  polling, mesures et horloge avant historique.
- Suite complète, lint, typecheck strict et build à relancer avant
  publication ; lot préparé en local, non publié.
