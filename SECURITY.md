# Sécurité

Vmi3 est une application personnelle de lecture et d'analyse pour une
VMI Ventilairsec Purevent. Elle ne pilote pas la VMI : aucune commande
manuelle de réglage, aucun contournement de l'accès professionnel.

## Signaler un problème

Ne pas ouvrir d'issue publique pour une faille. Utiliser le signalement
privé de vulnérabilité de GitHub sur ce dépôt (onglet Security), sans y
joindre de données personnelles, de sauvegarde, ni de capture contenant
des identifiants. Décrire le comportement observé, la version (numéro
de build) et les étapes pour le reproduire.

## Périmètre

- La signature APK vit dans les secrets GitHub Actions, pas dans le
  dépôt. L'historique Git complet (clone miroir du dépôt public,
  branches, anciennes branches d'audit et tags, 81 commits) a été
  scanné par motifs le 23 décembre 2026 (jetons GitHub, clefs privées,
  clefs API connues) : aucun secret trouvé. Les 51 fichiers joints aux releases
  (APK) ont été contrôlés le même jour, noms et contenu, mêmes motifs :
  aucun suspect. Ce scan par motifs ne prouve pas l'absence de tout
  secret.
- Les actions GitHub sont épinglées par SHA de commit.
- Le vendor SheetJS est vérifié par empreinte SHA-256 en CI.
- Les dépendances sont suivies par Dependabot.
