# Points restants après les audits Claude et ChatGPT — 17 décembre 2026

Note de suivi après la PR n°1 fusionnée le 17 décembre 2026. Ces points ne sont pas corrigés par cette PR. Ils sont à traiter par lots séparés, testés, sans refonte géante et sans publication automatique.

## Priorité haute ou moyenne

- Stockage historique : demander le stockage persistant quand c’est possible, rappeler de faire une sauvegarde, et réfléchir à une deuxième copie hors IndexedDB WebView.
- Connexion Bluetooth : ajouter une annulation pendant la connexion, avec génération de session, pour éviter un état bloqué si l’utilisateur annule ou si une ancienne tentative répond trop tard.
- Transfert historique : compter comme incident une dernière ligne tronquée du flood, au lieu de la jeter silencieusement.
- Qualité des relevés : revoir la détection des pics pour l’historique Bluetooth, car les relevés sont souvent espacés d’environ 50 minutes et le critère actuel de voisins à 30 minutes la rend peu active.
- Météo du programme : afficher l’âge de la prévision et décider, seulement si Alexis le souhaite, d’un rafraîchissement pendant que l’application reste ouverte. Décision actuelle : appel unique à l’ouverture, pas de changement sans demande.
- Fuseau horaire météo : vérifier l’interprétation des heures Open-Meteo si le téléphone change de fuseau.
- Heures ambiguës au changement d’heure : signaler ou résoudre les heures d’import ambiguës au lieu de choisir silencieusement la première occurrence.
- Psychrométrie sous zéro : documenter ou corriger la limite Magnus eau/glace, avec tests près de zéro et en négatif.
- Mode 3 et codes saison : présenter comme hypothèses non validées tant qu’aucun relevé mode 3 et aucune confirmation firmware ne les établissent.
- Énergie : séparer clairement ventilateur, préchauffage, consommation totale et incertitude ; ne pas présenter une estimation ventilateur comme une consommation complète.
- Incertitudes de prévision : garder visible que le programme anticipe, mais que le verdict sur mesures fraîches décide.

## Interface et accessibilité

- Barre d’onglets : vérifier qu’elle reste utilisable et visible sur petit écran, avec l’onglet actif ramené en vue si besoin.
- Analyses : alléger ou replier davantage si l’écran devient trop long.
- Progression du transfert : éviter d’annoncer un pourcentage trompeur quand le compteur VMI donne la taille du tampon plutôt que le nombre de lignes occupées.
- Accessibilité : compléter les rôles ARIA des onglets, nommer la progression, limiter les annonces aria-live pendant le transfert, vérifier les contrastes et corriger la variable CSS `--warning` / `--warn`.
- Nettoyage interface : retirer les textes morts, vérifier les clés React du journal et les fichiers partagés temporaires.

## Android, CI et documentation

- Harmoniser les versions Android et package : `versionName` 0.5.0 contre package 0.6.0 signalés par les audits.
- Resserrer le FileProvider Android et nettoyer les fichiers partagés en cache.
- Workflow APK : ajouter lint et contrôles cohérents avec CI avant publication d’une Release.
- Tests : ajouter des tests de composants React et, si possible, du code Java/Android.
- Dépendances et secrets : renforcer la CI sur les vulnérabilités, les secrets et Dependabot.
- Documentation BTSnoop : actualiser, car le code appelle maintenant `syncClock()` contrairement à un ancien document.
- Documentation du protocole : continuer à distinguer ce qui est prouvé sur la VMI d’Alexis, ce qui vient de la documentation publique et ce qui reste inconnu.

## Points déjà ouverts avant ces audits

- Capture BTSnoop complète jusqu’à la fin naturelle d’un transfert historique, quand Alexis aura un moment tranquille.
- Audit d’isolation des processus partout : couplages réels, priorités, lots séparés testés. La PR n°1 ne traite qu’un couplage précis, transfert Bluetooth contre recalcul des analyses.
- Formulation « extérieur 5 °C, sous le seuil de 5 °C » à vérifier dans l’état actuel du code.
- Réintroduction éventuelle des 629 relevés marqués `factoryTest` par l’ancienne migration Vmi2, seulement après vérification de leur nature réelle.
- Nouvelle analyse médiane d’humidité absolue enlevée par heure et par mode à écart comparable : conçue, mais à construire quand l’échantillon mode 2 sera plus parlant ou à l’approche de l’intersaison de printemps.
- Simplification possible du profil salon 7 jours et marge d’annonce d’humidité vers 53 % : pistes à valider sur plus de données, pas des décisions prises.


## État local au 17 décembre 2026 au soir

Faits en local, non publiés, après la PR n°1 :

- stockage persistant demandé en best effort et état affiché dans Données, avec rappel que la sauvegarde exportée reste nécessaire ;
- dernière ligne datée tronquée du flood comptée comme incident ;
- détection des pics adaptée à l’espacement BLE réel, voisins jusqu’à 75 minutes, seuils forts conservés ;
- âge de la prévision météo affiché, appel unique à l’ouverture inchangé ;
- heures Open-Meteo lues en Europe/Paris même si le téléphone change de fuseau ;
- heures importées ambiguës au changement d’heure comptées, signalées et marquées sur le relevé ;
- psychrométrie sous zéro en coefficients Magnus sur glace, tests ajoutés ;
- mode 3 étiqueté hypothèse non validée dans les réglages ;
- progression du transfert sans pourcentage trompeur, tampon annoncé étiqueté comme maximum ;
- accessibilité simple : onglets clavier/ARIA, panneau associé, progression nommée, annonces de transfert limitées, focus des résumés, variable `--warn` corrigée ;
- versions Android/package harmonisées à 0.6.0 ;
- documentation BTSnoop actualisée pour `syncClock()` et le compteur tampon.

Restent volontairement ouverts : annulation de connexion avec génération de session, FileProvider/cache Android natif, workflow APK distant, tests Java/composants, deuxième copie hors IndexedDB, allègement d’Analyses, capture BTSnoop complète, isolation complète des processus et sujets exigeant données ou décision d’Alexis.
