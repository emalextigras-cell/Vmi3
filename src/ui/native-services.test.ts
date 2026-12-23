import { describe, expect, it, vi } from 'vitest';

/** Partage Android : l'échec doit remonter, jamais être avalé (audit). */
const plugin = vi.hoisted(() => ({
  shareFile: vi.fn(),
  saveFile: vi.fn(),
  getAppInfo: vi.fn(),
  downloadAndInstall: vi.fn(),
  startHistoryService: vi.fn(),
  stopHistoryService: vi.fn(),
  addListener: vi.fn(),
}));
const capacitor = vi.hoisted(() => ({ isNativePlatform: vi.fn(() => true) }));

vi.mock('@capacitor/core', () => ({
  Capacitor: capacitor,
  registerPlugin: () => plugin,
}));

import {
  nativeSaveFile, nativeShareFile, saveErrorMessage, shareErrorMessage,
} from './native-services';

describe('nativeShareFile', () => {
  it('propage l’échec du plugin au lieu de le masquer', async () => {
    plugin.shareFile.mockRejectedValueOnce(new Error('aucune activité de partage'));
    await expect(nativeShareFile('vmi.csv', 'a;b', 'text/csv'))
      .rejects.toThrow('aucune activité de partage');
  });

  it('retourne true quand le partage aboutit', async () => {
    plugin.shareFile.mockResolvedValueOnce({ shared: true, fileName: 'vmi.csv' });
    await expect(nativeShareFile('vmi.csv', 'a;b', 'text/csv')).resolves.toBe(true);
  });

  it('message d’erreur visible : fichier, cause, rien enregistré', () => {
    const message = shareErrorMessage('vmi-historique.csv', new Error('refusé'));
    expect(message).toContain('vmi-historique.csv');
    expect(message).toContain('refusé');
    expect(message).toContain('Rien n’a été enregistré');
  });
});


describe('nativeSaveFile', () => {
  it('retourne saved seulement après écriture confirmée par le plugin', async () => {
    plugin.saveFile.mockResolvedValueOnce({ saved: true, fileName: 'vmi.json' });
    await expect(nativeSaveFile('vmi.json', '{}', 'application/json'))
      .resolves.toBe('saved');
  });

  it('annulation du sélecteur : résultat cancelled, pas une erreur', async () => {
    plugin.saveFile.mockResolvedValueOnce({
      saved: false, cancelled: true, fileName: 'vmi.json',
    });
    await expect(nativeSaveFile('vmi.json', '{}', 'application/json'))
      .resolves.toBe('cancelled');
  });

  it('propage un échec d’écriture et le message dit rien enregistré', async () => {
    plugin.saveFile.mockRejectedValueOnce(new Error('dossier refusé'));
    await expect(nativeSaveFile('vmi.json', '{}', 'application/json'))
      .rejects.toThrow('dossier refusé');
    expect(saveErrorMessage('vmi.json', new Error('dossier refusé')))
      .toContain('Rien n’a été enregistré');
  });
});
