import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Export UI : en natif, un échec de partage est affiché (alert) et ne
 * retombe pas sur le blob inopérant en WebView ; en web, le
 * téléchargement classique reste utilisé.
 */
const native = vi.hoisted(() => ({
  isNative: vi.fn(() => true),
  nativeShareFile: vi.fn(),
}));

vi.mock('./native-services', () => ({
  isNative: native.isNative,
  nativeShareFile: native.nativeShareFile,
  shareErrorMessage: (name: string, error: unknown) =>
    `Export de ${name} échoué (${error instanceof Error ? error.message : String(error)})`,
}));

import { download } from './common';

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('download', () => {
  it('natif en échec : alert visible, aucun repli blob, retourne false', async () => {
    native.isNative.mockReturnValue(true);
    native.nativeShareFile.mockRejectedValueOnce(new Error('partage refusé'));
    const alert = vi.fn();
    const createElement = vi.fn();
    vi.stubGlobal('window', { alert });
    vi.stubGlobal('document', { createElement });

    await expect(download('vmi.csv', 'a;b', 'text/csv')).resolves.toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0]?.[0]).toContain('vmi.csv');
    expect(alert.mock.calls[0]?.[0]).toContain('partage refusé');
    expect(createElement).not.toHaveBeenCalled();
  });

  it('natif OK : pas d’alert, retourne true', async () => {
    native.isNative.mockReturnValue(true);
    native.nativeShareFile.mockResolvedValueOnce(true);
    const alert = vi.fn();
    vi.stubGlobal('window', { alert });

    await expect(download('vmi.csv', 'a;b', 'text/csv')).resolves.toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it('web : téléchargement blob classique, retourne true', async () => {
    native.isNative.mockReturnValue(false);
    const click = vi.fn();
    vi.stubGlobal('window', { alert: vi.fn() });
    vi.stubGlobal('document', {
      createElement: () => ({ href: '', download: '', click }),
    });
    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:fake',
      revokeObjectURL: vi.fn(),
    });

    await expect(download('vmi.csv', 'a;b', 'text/csv')).resolves.toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(native.nativeShareFile).not.toHaveBeenCalled();
  });
});
