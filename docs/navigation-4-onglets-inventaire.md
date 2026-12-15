# Navigation 4 onglets — inventaire bloc par bloc (15/12/2026)

Demande Alexis : onglet Graphiques plein, fusion Accueil + Direct +
Diagnostic, fusion Historique + Données, sans perdre de données.
Vérification : chaque bloc ci-dessous existe avant et après, seul
l'emplacement change. Aucune donnée locale touchée (IndexedDB,
imports, archives inchangés).

## Accueil (fusion Accueil + Direct + Diagnostic)

- Alertes codes, verdict une phrase, confiance.
- Conditions intérieur salon / extérieur air entrant : température,
  HR %, HA g/m³ des deux côtés, différences ΔT / ΔHR / ΔHA.
- Période analysée + bouton Changer dans Analyses.
- Guide premier lancement (connexion ci-dessus, historique manuel à part).
- Réglages / état VMI en section séparée, essentiels visibles,
  détails repliés.
- Bandes par heure et par jour (médianes de la période).
- Constats et points à surveiller repliés, méthode.
- Direct et connexion : boutons connecter/reconnecter/choisir/
  déconnecter, mise à l'heure, fraîcheur des flux, valeurs écartées,
  cartes salon/sondes P0-P1/ΔHA/débit/renouvellement/vitesse/volume/
  filtre/jours/boost/surventilation/vacances/débit fixe/limite été/
  préchauffage, méthode. Doublon « dernières valeurs connues »
  déconnecté retiré de l'affichage seulement : déjà en Accueil
  au-dessus, datées, aucune donnée perdue.
- Diagnostic replié : copier diagnostic, vérifier/installer mise à
  jour, version/build, verrou d'écran, relevés exploitables, journal
  décalage horloge, journal des étapes, alertes codes.

## Graphiques (nouveau, extrait d'Analyses)

- Sélecteur de période partagé (presets + personnalisée), même
  période qu'Analyses, curseur heure précise et légendes de
  TimeChart inchangés.
- Humidité relative, humidité absolue calculée, températures,
  débit rapporté, régime moteur. Note placeholders/reconstruites.

## Analyses (allégé, graphiques retirés vers Graphiques)

- Sélecteur de période partagé.
- Hygrométrie observée (période, passé) + cartes + méthode repliée.
- Santé moteur : conclusion langage simple d'abord, chiffres ensuite.
- Heures favorables observées sur la période (passé), étiquetées
  distinctes du programme prévu 24 h, bande horaire, tableau replié.
- Programme prévu prochaines 24 h (prévision), verdict de démarrage,
  seuils, régulation observée repliée avec conclusion montées/
  descentes langage simple d'abord, comparaison saison puis mode.
- Énergie ventilateur estimée, diagnostic hebdomadaire, qualité.

## Historique et Données (fusion Historique + Données)

- Historique : téléchargement manuel, terminer/conserver, Tout
  retélécharger, export CSV brut, progression, message, comment ça
  marche, conservation/plafond, partielles, stockage, relevés
  exploitables, horloge fausse, relevés futurs. Progression du
  transfert manuel visible sous les onglets, message lacunaire
  conservé. (Historique automatique à la connexion retiré le
  15/12/2026 : voir audit nettoyage historique séparé.)
- Données : vue d'ensemble, couverture, import CSV/XLSX, archives
  sources, rapports et exports, sauvegarde/restauration,
  conservation historique BLE, effacement. Inchangés.
