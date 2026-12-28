# Sécurité

Vmi3 est une application personnelle de lecture et d'analyse pour une
VMI Ventilairsec Purevent. Elle ne pilote pas la VMI : aucune commande
manuelle de réglage, aucun contournement de l'accès professionnel.

## Signaler un problème

Ne pas ouvrir d'issue publique pour une faille et ne joindre ni
données personnelles, ni sauvegarde, ni capture contenant des
identifiants. Avant publication, le signalement privé de
vulnérabilité de GitHub doit être activé et testé sur ce dépôt
(onglet Security) ; tant que ce n'est pas vérifié, cette page ne
promet pas une porte qui n'existe peut-être pas. Décrire le
comportement observé, la version (numéro de build) et les étapes
pour le reproduire, sans secret dans le message.

## Périmètre

- Aucun secret ne doit vivre dans le dépôt. Un scan par motifs du
  23 décembre 2026 n'avait rien trouvé sur l'historique alors relu,
  mais il ne couvre pas l'état actuel à publier. Avant publication :
  scan de tout l'historique actuel en échec fermé, relecture humaine
  des captures, des données personnelles et du diff complet. Ce scan
  par motifs ne prouve pas l'absence de tout secret.
- Les actions GitHub sont épinglées par SHA de commit.
- Le vendor SheetJS est vérifié par empreinte SHA-256 en CI.
- Les dépendances npm et les actions GitHub sont suivies par
  Dependabot, mensuellement (`.github/dependabot.yml`) ; le vendor
  SheetJS, hors npm, reste suivi manuellement.
