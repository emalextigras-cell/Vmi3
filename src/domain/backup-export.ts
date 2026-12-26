/** Mention exacte du manifeste quand la lecture des imports a échoué. */
export function importedLoadExclusion(importedCount: number): string {
  return importedCount > 0
    ? `${importedCount} relevé(s) importé(s) valide(s) inclus ; entrées `
      + 'importées invalides ou illisibles non incluses : lecture '
      + 'initiale partiellement échouée.'
    : 'Relevés importés illisibles non inclus : lecture initiale '
      + 'échouée, historique BLE seul sauvegardé.';
}

/**
 * L'export de sauvegarde reste permis malgré des imports illisibles :
 * seuls le chargement initial et un transfert en cours le bloquent.
 * App l'utilise pour backupReady seulement. runDataOperation ne
 * l'appelle pas : l'export lui passe séparément
 * allowImportedLoadFailure ; les autres opérations restent bloquées.
 */
export function backupExportAllowed(
  dataLoaded: boolean, downloading: boolean,
): boolean {
  return dataLoaded && !downloading;
}
