# Analyse BTSnoop — session VMI+ (téléchargement d'historique)

Capture fournie par Alexis (`btsnoop_hci_0_75bx.log`, 482 Ko), réalisée avant la
création de Vmi2 pendant un téléchargement d'historique avec l'application
officielle VMI+. Analysée le 2026-12-12 par parsing btsnoop/HCI/ATT en Python
(pas de tshark sur la machine). Adresses MAC et numéro de série masqués.

## Contenu de la capture

- Format btsnoop v1, HCI H4, **4 333 enregistrements**, durée **158,3 s**
  (2026-11-12 13:30:35 → 13:33:13 UTC, horloge du téléphone).
- ~20,8 s de démarrage pile Bluetooth + scan (advertising « VisionAir » vu,
  service 128 bits annoncé), puis **une seule connexion LE** (handle 0x40,
  rôle central, adresse publique masquée `..a000`).
- **Aucune déconnexion dans la capture** : elle se termine en pleine session,
  au milieu du transfert d'historique. On ne sait donc pas comment VMI+ ferme
  (stopNotifications ou disconnect direct : non observable ici).
- 2 054 paquets ATT : 1 892 notifications, 43 écritures avec réponse
  (toutes acquittées), découverte GATT complète ×2, 18 erreurs ATT
  « Attribute Not Found » normales de fin de découverte.

## Négociation et paramètres de liaison

- **MTU** : la VMI demande 185, le téléphone répond 517 → MTU effectif **185**.
  Les notifications font 182 octets (= MTU − 3), largement paddées de zéros.
  Web Bluetooth ne permet pas de régler le MTU ; Chrome négocie le sien, la
  VMI plafonne de toute façon à 185.
- Intervalle de connexion : négocié à 63,75 ms / latence 4, puis l'app
  demande un mode rapide 15 ms / latence 0 pendant les phases actives, puis
  retour à 63,75 ms. Non contrôlable en Web Bluetooth.
- Pas d'appairage SMP visible (juste un échange L2CAP CID 5, probablement
  paramètres de connexion) : la VMI ne demande pas de bonding.

## Carte GATT (handles)

| Handles | Service | Caractéristique | Propriétés |
|---|---|---|---|
| 0x0001–0x0007 | 0x1800 GAP | 0x2A00, 0x2A01, 0x2A04 | — |
| 0x0008–0x000B | 0x1801 GATT | 0x2A05 (valeur 0x000A, CCCD 0x000B) | indicate |
| 0x000C–0x0010 | `0003cab5…` télémétrie | `0003caa2…` valeur **0x000E**, CCCD **0x000F**, 0x2901 en 0x0010 | notify, read |
| 0x0011–0x0015 | `0003cbbb…` commande | `0003cbb1…` valeur **0x0013**, CCCD **0x0015**, 0x2901 en 0x0014 | notify, read, write |

Confirme l'inventaire Vmi3 du 2026-12-12 : exactement deux caractéristiques
utiles, aucune annexe notify/indicate dans les services VMI. (Le 0x2A05 du
service GATT est en indicate ; Chrome ne l'expose pas aux pages, et VMI+ ne
l'active pas non plus : aucun CCCD écrit sur 0x000B.)

## Séquence de connexion VMI+ (temps relatifs au début de capture)

1. `+20,787 s` connexion LE établie.
2. `+20,812 s` échange MTU (initié par la VMI).
3. Découverte GATT **complète** (tous services, caractéristiques,
   descripteurs), ~1,27 s. Ordre : GAP, GATT, télémétrie, commande
   (ordre des handles).
4. `+22,074 s` CCCD télémétrie = 0x0001 (acquitté en 29 ms), puis
   `+22,119 s` CCCD commande = 0x0001 (acquitté en 103 ms).
   **Télémétrie d'abord, commande ensuite** — même ordre par défaut que Vmi3.
5. Premières commandes sur le canal commande (trames `a5 b6 10 06 05 <reg>
   00 00 00 00 <crc>`), espacées d'environ 0,5 s, chacune acquittée ATT et
   suivie d'une réponse télémétrie :
   - registre 3 → trame type 0x01 (état, 61 octets utiles) ;
   - registre 6 → type 0x02 ; registre 7 → type 0x03.
   Écho sur le canal commande : trame type 0x10 reprenant le registre lu.
6. `+25,235 s` **mise à l'heure** : trame `a5 b6 1a 06 06 <aa mm jj hh mm ss>
   <crc>` → acquittement type 0x23.
7. Séquence historique (voir ci-dessous) à partir de `+25,952 s`.
8. Polling registres 3/6/7 toutes les **12 s** pendant tout le transfert
   (même cadence que Vmi2/Vmi3), écritures acquittées mais réponses
   télémétrie presque toujours absentes pendant le flood d'historique.
9. `+33,955 s` **seconde découverte GATT complète** sans déconnexion,
   réécriture des deux CCCD (acquittements 19 et 25 ms), reprise du polling.
   Le flood d'historique n'est pas interrompu. Probable `discoverServices()`
   relancé par l'app Android (reprise d'activité ou rafraîchissement).

Aucune écriture de réglage : uniquement lectures de registres, mise à
l'heure, et la séquence historique.

## Protocole de téléchargement d'historique

Séquence exacte (déjà connue de Vmi2, ici confirmée sur le fil) :

| Écriture (registre, valeur 0) | Réponse télémétrie | Délai |
|---|---|---|
| 0x2C | type 0x50, 21 octets, payload quasi nul | ~286 ms |
| 0x20 | type 0x04, sous-type 0x02, **compteur u16 = 824** (lignes annoncées) | ~218 ms |
| 0x22 | flood de trames type 0x30 | début ~284 ms après |

Trames 0x30 (1 880 reçues dans la capture) :

- En-tête `a5 b6 30 06 6e` puis 4 octets constants sur toute la session
  (`37 27 51 12`, probablement un identifiant/horodatage de transfert),
  **séquence u16** (octets 9–10, numéro de ligne, 0 → 399 observés),
  octet 11 = type de bloc (0 = en-tête, 1 = métadonnées, 5 = lignes de
  données ; transition à la séquence 26), **index de fragment** octet 12
  (0, 10, 20, 30, 40 : 5 fragments par ligne datée), octet 13 = 0.
- Texte CSV latin-1 à partir de l'octet 14, terminé par un zéro, max
  **85 caractères utiles** par fragment ; checksum XOR sur les octets
  2..114, valeur à l'octet 115 ; padding zéros jusqu'à 182 octets.
- Réassemblage : en-tête avec identité machine (série masquée), dates
  d'installation/production, versions méca/élec/SW, puis en-têtes de
  colonnes, puis lignes datées `JJ/MM/AAAA hh:mm:ss;…` en ordre
  **décroissant** (du plus récent au plus ancien), champs séparés par `;`,
  décimales à virgule. 370 lignes datées réassemblées dans la capture,
  couvrant plusieurs années (la VMI remonte jusqu'à 2018 dans ce transfert).
- **Transfert incomplet dans la capture** : compteur annoncé 824 lignes,
  séquence 399 atteinte à la fin (131 s de flood, ~14,4 trames/s,
  ~130 Ko de texte utile). Extrapolation : transfert complet ≈ 4 à 5 min.
  Aucun acquittement applicatif par fragment, aucune pagination demandée
  par l'app : la VMI pousse tout, l'app écoute. Pas de marqueur de fin
  observable (capture coupée avant).
- **Corruptions observées** : 10 trames 0x30 avec checksum XOR invalide et
  4 notifications sans en-tête `a5 b6` (fragment texte brut ou zéros),
  toutes pendant le polling concurrent. Une ligne peut donc arriver
  incomplète ou corrompue : la garde d'intégrité de Vmi2
  (`bluetooth-history-stream.js` : séquence + index de fragment, rejet des
  trous/doublons) est justifiée par la capture. Pour Vmi3, envisager de
  **suspendre le polling pendant le transfert** (VMI+ ne le fait pas, et
  paie des corruptions) ou de tolérer/rejeter proprement les lignes
  touchées.

## Différences utiles vs Vmi3 actuel

- Même ordre CCCD (télémétrie → commande), même polling 12 s registres
  3/6/7, mêmes trames : la séquence Vmi3 par défaut est alignée sur VMI+.
- VMI+ fait une découverte **complète** (tous services) à chaque session,
  et la refait même en pleine session sans dommage ; Vmi3 énumère les deux
  services connus. La stratégie « découverte complète » de Vmi3 (tentative 3)
  est donc un comportement que la VMI tolère bien.
- VMI+ réécrit les CCCD à 0x0001 alors qu'ils sont déjà actifs (2e
  découverte) sans blocage — côté natif. Ça ne préjuge pas du comportement
  de Chrome, où le blocage observé le 2026-12-12 reste côté navigateur.
- VMI+ met la VMI à l'heure à chaque connexion (trame 0x1A) avant
  l'historique. Vmi3 fait maintenant de même via `syncClock()` à la
  connexion : c'est une écriture connue et bornée, distincte de tout
  réglage ou pilotage. L'historique, lui, reste manuel et séparé.
- Fermeture de session non observable (capture coupée) : rien à en déduire
  sur stopNotifications.

## Réutilisable pour migrer l'historique dans Vmi3

1. Séquence registres 0x2C → 0x20 (compteur) → 0x22 (flood), confirmée.
2. Format trame 0x30 complet ci-dessus ; le décodeur Vmi3 actuel ne
   reconnaît que la validité — porter le payload/séquence/fragment de
   `bluetooth-decoder.js` (Vmi2) et la garde d'intégrité
   `bluetooth-history-stream.js`, déjà conçues à partir de cette capture.
3. Le compteur annoncé (824 ici) est la taille du tampon, pas une
   preuve du nombre de lignes occupées : ne pas en faire un pourcentage
   exact. Prévoir ~5 min de transfert complet, session à garder ouverte,
   polling suspendu pendant le flood, lignes décroissantes, arrêt
   anticipé possible quand on atteint une ligne déjà connue (borne de
   synchronisation reprise et durcie dans Vmi3).
4. Texte latin-1, `;`, virgules décimales : même parseur CSV que l'import
   Vmi2.

## Limites

- Une seule session, un seul téléphone, transfert tronqué : pas de fin de
  transfert, pas de déconnexion, pas de reconnexion observées.
- Le rôle exact des registres 0x2C (réponse 0x50) et des 4 octets constants
  des trames 0x30 reste inféré.
- Horloge de capture = horloge téléphone (2026) ; les dates internes de la
  VMI peuvent différer.

## Vérification croisée Vmi2 ↔ capture (2026-12-12, avant portage Vmi3)

Comparaison de l'implémentation historique Vmi2 avec la capture ; la
capture fait foi en cas de divergence. **Aucun écart bloquant trouvé** :

- Séquence registres : `startHistoryTransfer` envoie 0x2C → 0x20 → 0x22
  après `setClock` (trame 0x1A, ack 0x23 attendu) — identique à VMI+.
- Décodeur : trame 0x30 longueur 116, checksum XOR octets 2..114 valeur
  octet 115, séquence u16 octets 9-10, fragment octet 12, payload dès
  l'octet 14 jusqu'au zéro — identique à la capture.
- Compteur : type 0x04 sous-type 0x02, u16 octets 6-7 (824) — identique.
- Garde d'intégrité (`bluetooth-history-stream.js`) : ordre
  séquence/fragment, doublons, trous, ligne condamnée, 5 fragments pour
  les lignes datées déterminés par le début CSV (l'octet 11 contredit la
  règle sur la première ligne de données, bloc 1 à la séquence 25) —
  cohérent avec la capture, y compris les 10 checksums invalides et
  4 notifications sans en-tête observées.
- En-tête : données après la ligne `Date;Event;…`, métadonnées ignorées
  avant — présent dans la capture à l'offset texte 445.
- Validation ligne : date réelle + compteur de jours colonne 12 —
  conforme aux lignes réassemblées.
- Arrêt anticipé : borne = ligne déjà connue d'un transfert certifié
  (`syncPartial` exclu), inactivité 20 s (`armDownloadTimeout`) —
  mécanismes Vmi2 non observables dans la capture tronquée, conservés.
- Écart assumé Vmi3 vs VMI+/Vmi2 : polling **suspendu** pendant le
  transfert (VMI+ pollait pendant le flood et payait des corruptions ;
  Vmi2 attendait la fin du polling en cours mais ne le suspendait pas
  explicitement dans le service). Fin de transfert Vmi3 : compteur
  annoncé atteint, borne connue, inactivité 20 s ou annulation.
