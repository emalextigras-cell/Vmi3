import { describe, expect, it } from 'vitest';
import { backupExportAllowed, importedLoadExclusion } from './backup-export';

describe('export sauvegarde imports illisibles', () => {
  it('débloque App malgré importedLoadOk faux', () => {
    // App : backupReady = backupExportAllowed(dataLoaded, downloading),
    // sans importedLoadOk ; runDataOperation reçoit
    // allowImportedLoadFailure pour l'export seulement.
    expect(backupExportAllowed(true, false)).toBe(true);
    expect(backupExportAllowed(false, false)).toBe(false);
    expect(backupExportAllowed(true, true)).toBe(false);
  });
  it('mention exacte si imports valides partiels inclus', () => {
    expect(importedLoadExclusion(3)).toContain('3 relevé(s) importé(s) valide(s) inclus');
    expect(importedLoadExclusion(3)).not.toContain('historique BLE seul');
    expect(importedLoadExclusion(0)).toContain('historique BLE seul sauvegardé');
  });
});
