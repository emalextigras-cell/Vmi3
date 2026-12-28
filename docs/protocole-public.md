# Protocole VMI Purevent — ce qui est établi, probable, inconnu

Projet non officiel, sans lien avec Ventilairsec. Lecture et analyse
seulement : aucune commande de réglage, aucun contournement de
l'accès professionnel. Les écritures Bluetooth de Vmi3 se limitent à
la mise à l'heure et aux demandes de lecture de registres.

Matériel observé : Ventilairsec VMI Purevent, firmware 6.4.2,
assistant Bluetooth. Un autre modèle ou firmware peut différer :
rapporter les écarts avec captures de trames brutes, sans données
personnelles.

Une étiquette se gagne par l'observation, jamais par répétition.
Trois niveaux : **certain** (observé et vérifié), **probable**
(compatible avec les observations, non démontré), **inconnu**
(présent dans les trames, signification non établie).

## Certain, sur Purevent firmware 6.4.2 observé

- Connexion Bluetooth, trames de lecture de registres et
  notifications, checksum vérifié ; une trame à checksum invalide ou
  en-tête inconnu est rejetée.
- Historique téléchargé manuellement, séparé des mesures en direct ;
  le flux résiduel est drainé jusqu'au silence avant de reprendre.
- Températures et humidités dedans/dehors, mode de régulation choisi
  par l'utilisateur ; les paliers internes de débit ne sont pas un
  réglage utilisateur.
- Consigne de préchauffage à 4 °C : minimum de préchauffage, jamais
  « désactivé ».
- Atténuation assistant à 255 : pas de mesure, pas une valeur.
- Compteur de filtre en jours ; l'indice séparé à 90 % ne bouge pas
  et n'est pas un encrassement mesuré.
- L'horloge de l'historique n'est pas fiable : aucune correction
  numérique n'est appliquée, les heures reconstruites sont
  approximatives.

## Probable

- P1 : air entrant avant résistances de préchauffage ; P0 : air livré
  après résistances. Étiquettes documentées (documentation publique
  EnOcean) et cohérentes avec les observations — l'écart P0−P1 apparaît
  quand le préchauffage est actif et disparaît sinon — mais non
  confirmées directement sur le firmware 6.4.2 observé. Vmi3 calcule
  l'écart d'humidité absolue depuis P1 et le coût thermique depuis P0.
- Cons Dp : consigne probable de pression différentielle, fonction
  déterministe du débit, unité inconnue. Pas une mesure.
- Code 35 : activité probable hors cycle diurne, cause non prouvée.
- TRMN : moyenne longue probable de la température entrante, formule
  et sigle inconnus.
- Octet 43 : mode vacances probablement booléen, à confirmer par
  observation directe.
- Champ d'humidité constructeur : très probablement en g/kg, pas en
  g/m³. Le programme de conseil garde son calcul Magnus en g/m³.
- Code saison : valeurs observées 0, 1 et 2 selon les blocs ; 1
  partout du 20 novembre au 20 décembre 2026 ; le déclencheur n'est
  pas prouvé.

## Inconnu

- Plusieurs octets des trames en direct et codes d'événement :
  présents, conservés bruts, non interprétés.
- Débit réel mesuré : seuls des débits nominaux par palier sont
  connus, jamais présentés comme mesurés.
- Bénéfice général d'un mode : seule une fenêtre favorable vérifiée
  sur mesures fraîches est conseillée, jamais un bénéfice promis.

## Contribuer

Tester sur un autre modèle ou firmware et rapporter ce qui diffère,
captures brutes à l'appui. Dire pour chaque étiquette proposée :
certain, probable ou inconnu, et l'observation qui la fonde.
Aucune donnée personnelle, de maison ou de client, aucun secret,
aucun code d'accès, aucune écriture inconnue vers la VMI.
