# Audit isolation — flood historique et mesures directes (15/12/2026)

## Fait établi (diagnostic build 137 d'Alexis)

Mesures d'abord fonctionne : premier polling 3/3 flux, mise à l'heure,
historique automatique ensuite, segment borné terminé en quelques
secondes. Mais la VMI continue d'émettre son tampon de 824 lignes.
Après la borne de drainage de 20 s, le polling reprend et le registre
état (3) reste sans réponse toutes les 12 s : les mesures vieillissent
pendant des minutes alors que la session est connectée. Le flood
historique et les mesures directes partagent le même canal commande et
la même file d'émission de la VMI ; ils ne sont pas isolés côté caisson.

Défaut d'isolation côté app corrigé dans ce lot : la boucle de polling
s'arrêtait au premier registre sans réponse, donc salon (6) et sondes
(7) n'étaient même pas essayés. Chaque registre est désormais essayé
indépendamment, et l'état affiché reste honnête (« mesures directes en
pause jusqu'à la fin du flood ») tant qu'aucun registre ne répond
pendant le flood résiduel. La capture BTSnoop VMI+ montre toutefois des
réponses télémétrie presque toujours absentes pendant le flood, tous
registres confondus, avec des trames historiques corrompues : ce
correctif est nécessaire, pas suffisant à lui seul.

## Options

1. **Différer / espacer l'historique automatique.** Différer de
   quelques minutes protège le verdict de démarrage (déjà acquis) mais
   déplace le gel des mesures, il ne le supprime pas. Espacer (ne pas
   retélécharger si la dernière synchronisation réussie date de moins
   d'environ 45–55 min, l'historique étant horaire) réduit le nombre
   de floods, pas leur effet. Sûr, sans écriture nouvelle, mais
   contraire en partie à « à chaque connexion » : décision Alexis.
2. **Commande d'arrêt du flood.** La documentation générique VMI+
   nomme le registre 0x21 `StopCSV`, entre 0x20 `CsvLength` et 0x22
   `StartCsvV2`. Non observée dans la capture BTSnoop, non confirmée
   sur Purevent logiciel 6.4.2, absente de la référence Purevent
   publique prioritaire. C'est une écriture nouvelle sur la VMI :
   aucun essai sans autorisation explicite d'Alexis, un seul essai
   différentiel, journal complet, repli déconnexion si comportement
   inattendu. Si elle fonctionne, c'est la vraie isolation.
3. **Déconnexion / reconnexion après le segment borné.** Indices
   favorables : Vmi2 coupait volontairement la liaison à la borne ;
   dans le diagnostic build 137, la seconde session trouve le silence
   immédiatement après 1 925 fragments résiduels de la première, ce
   qui suggère que la déconnexion arrête le flood côté VMI. Coûts :
   reconnexion automatique contraire à la règle actuelle « connexion
   manuelle uniquement », délai de stabilisation après déconnexion
   (5 s), risque d'échec de reconnexion laissant l'app déconnectée,
   mise à l'heure répétée, boucle historique à empêcher. À ne pas
   automatiser sans décision explicite ; d'abord un essai manuel
   d'Alexis : après un téléchargement automatique, déconnecter,
   attendre quelques secondes, reconnecter, vérifier que les mesures
   reviennent fraîches et restent fraîches.
4. **Autres registres pendant le flood.** Fait dans ce lot pour
   6/7 après échec de 3. Aucun autre registre de lecture connu ne
   contourne le canal occupé ; ne pas sonder de registres inconnus.

## Recommandation

Court terme : ce lot (isolation des registres + état honnête), puis
essai manuel déconnexion/reconnexion par Alexis. Si l'essai confirme
que la déconnexion tue le flood, choisir ensemble entre recyclage de
session automatisé après historique automatique et essai encadré de
`StopCSV` 0x21. En parallèle, envisager l'espacement horaire de
l'historique automatique. Ne pas publier de recyclage automatique ni
d'écriture 0x21 sur la seule base de cet audit.

## Décision du 15/12/2026 après essai manuel

L'essai déconnexion/reconnexion a montré la boucle : chaque
reconnexion relançait l'historique automatique et recréait un flood.
Alexis a décidé de mettre le téléchargement d'historique à part :
connexion = mesures directes et verdict seulement, historique manuel
dans Historique et Données, mesures en pause annoncées pendant le
transfert. Ni StopCSV 0x21 ni recyclage automatisé ne sont retenus.
Détail et nettoyage : `docs/audit-nettoyage-historique-separe-2026-12-15.md`.

## Décision du 15/12/2026, drainage jusqu'au silence

Après le build 141, le transfert manuel restait suivi d'un polling
repris à la borne de drainage de 20 s, avec registres 3/6/7 muets en
série tant que le flood durait. Alexis a choisi le retour au
comportement d'avant le build 132 : drainage jusqu'au silence après
un transfert manuel, aucun polling pendant le flood, état honnête
« mesures directes en pause jusqu'à la fin du flood », reprise propre
au silence. Un plafond de sécurité de 10 minutes subsiste uniquement
pour ne pas geler indéfiniment si le flood ne s'arrête jamais ; passé
ce délai anormal, polling et watchdog reprennent et l'état reste
honnête tant que des fragments récents arrivent sans réponse. Même
règle avant un nouveau transfert : attendre le silence, renoncer au
plafond plutôt que démarrer par-dessus le flood. StopCSV 0x21 reste
en réserve documentée, non essayé.
