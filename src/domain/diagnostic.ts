/**
 * Shim de compatibilité : formatDiagnostic a déménagé dans ble/diagnostic.ts
 * (audit : casser le cycle domain -> ble). Conservé car le push snapshot
 * GitHub ne sait pas supprimer de fichier ; ne pas utiliser dans du nouveau
 * code, importer depuis '../ble/diagnostic'.
 */
export { formatDiagnostic } from '../ble/diagnostic';
