import { describe, expect, it, vi } from 'vitest';
import {
  LATEST_RELEASE_URL,
  apkAssetNameForVersionCode,
  checkForUpdate,
  parseLatestRelease,
  updateCheckMessage,
  releaseTagForVersionCode,
  versionCodeFromAssetName,
  versionCodeFromTag,
  type UpdateFetch,
} from './update';

/** Payload Release GitHub réaliste pour un versionCode donné. */
function releasePayload(versionCode: number, overrides: Record<string, unknown> = {}) {
  return {
    tag_name: releaseTagForVersionCode(versionCode),
    name: `Vmi3 build ${versionCode}`,
    body: 'Notes de version automatiques.',
    draft: false,
    prerelease: false,
    published_at: '2026-12-13T16:00:00Z',
    html_url: `https://github.com/emalextigras-cell/Vmi3/releases/tag/vmi3-${versionCode}`,
    assets: [
      {
        name: apkAssetNameForVersionCode(versionCode),
        browser_download_url:
          `https://github.com/emalextigras-cell/Vmi3/releases/download/`
          + `vmi3-${versionCode}/Vmi3-${versionCode}.apk`,
      },
    ],
    ...overrides,
  };
}

function fetchReturning(payload: unknown, status = 200): UpdateFetch {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }));
}

describe('convention de nommage', () => {
  it('tag et asset portent le versionCode', () => {
    expect(releaseTagForVersionCode(142)).toBe('vmi3-142');
    expect(apkAssetNameForVersionCode(142)).toBe('Vmi3-142.apk');
    expect(versionCodeFromTag('vmi3-142')).toBe(142);
    expect(versionCodeFromAssetName('Vmi3-142.apk')).toBe(142);
  });

  it('rejette les formes hors convention', () => {
    expect(versionCodeFromTag('v1.0.0')).toBeNull();
    expect(versionCodeFromTag('vmi3-')).toBeNull();
    expect(versionCodeFromTag('vmi3-12a')).toBeNull();
    expect(versionCodeFromTag('vmi3-0')).toBeNull();
    expect(versionCodeFromTag(142)).toBeNull();
    expect(versionCodeFromAssetName('app-release.apk')).toBeNull();
    expect(versionCodeFromAssetName('Vmi3-142.apk.sha256')).toBeNull();
    expect(versionCodeFromAssetName(null)).toBeNull();
  });
});

describe('checkForUpdate', () => {
  it('à jour quand la dernière Release égale la version installée', async () => {
    const fetchFn = fetchReturning(releasePayload(142));
    const result = await checkForUpdate(142, { fetchFn });
    expect(result.status).toBe('up-to-date');
    if (result.status === 'up-to-date') {
      expect(result.currentVersionCode).toBe(142);
      expect(result.latest.versionCode).toBe(142);
      expect(result.latest.tag).toBe('vmi3-142');
    }
    expect(fetchFn).toHaveBeenCalledWith(
      LATEST_RELEASE_URL,
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: 'application/vnd.github+json' }),
      }),
    );
  });

  it('build 116 proposé à un build 115, sans cache HTTP', async () => {
    // Cas réel 14/12/2026 : Release vmi3-116 publiée, jamais proposée.
    const fetchFn = fetchReturning(releasePayload(116));
    const result = await checkForUpdate(115, { fetchFn });
    expect(result.status).toBe('available');
    expect(fetchFn).toHaveBeenCalledWith(
      LATEST_RELEASE_URL,
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(updateCheckMessage(result)).toContain('116');
    expect(updateCheckMessage(result)).toContain('115');
  });

  it('message explicite quand la vérification échoue', async () => {
    const result = await checkForUpdate(115, {
      fetchFn: fetchReturning({}, 403),
    });
    expect(updateCheckMessage(result)).toContain('HTTP 403');
    expect(updateCheckMessage(result)).toContain('build installé 115');
  });

  it('à jour aussi quand la Release est plus ancienne (build local en avance)', async () => {
    const result = await checkForUpdate(200, { fetchFn: fetchReturning(releasePayload(142)) });
    expect(result.status).toBe('up-to-date');
  });

  it('mise à jour disponible : URL de téléchargement, notes et date', async () => {
    const result = await checkForUpdate(141, { fetchFn: fetchReturning(releasePayload(142)) });
    expect(result.status).toBe('available');
    if (result.status === 'available') {
      expect(result.latest.versionCode).toBe(142);
      expect(result.latest.assetName).toBe('Vmi3-142.apk');
      expect(result.latest.downloadUrl).toBe(
        'https://github.com/emalextigras-cell/Vmi3/releases/download/vmi3-142/Vmi3-142.apk',
      );
      expect(result.latest.notes).toBe('Notes de version automatiques.');
      expect(result.latest.publishedAt).toBe('2026-12-13T16:00:00Z');
      expect(result.latest.releaseUrl).toContain('/releases/tag/vmi3-142');
    }
  });

  it('vérification bornée : fetch qui pend est annulé au délai maximal', async () => {
    const fetchFn: UpdateFetch = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('abort')));
    });
    const result = await checkForUpdate(141, { fetchFn, timeoutMs: 5 });
    expect(result).toEqual({
      status: 'unknown', currentVersionCode: 141,
      reason: 'network-error', httpStatus: null,
    });
  });

  it('404 (aucune Release encore) = unknown/no-release, sans exception', async () => {
    const result = await checkForUpdate(141, {
      fetchFn: fetchReturning({ message: 'Not Found' }, 404),
    });
    expect(result).toEqual({
      status: 'unknown',
      currentVersionCode: 141,
      reason: 'no-release',
      httpStatus: 404,
    });
  });

  it('erreur HTTP autre (403 rate-limit) = unknown/http-error', async () => {
    const result = await checkForUpdate(141, { fetchFn: fetchReturning({}, 403) });
    expect(result).toMatchObject({ status: 'unknown', reason: 'http-error', httpStatus: 403 });
  });

  it('erreur réseau = unknown/network-error, sans exception', async () => {
    const fetchFn: UpdateFetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const result = await checkForUpdate(141, { fetchFn });
    expect(result).toEqual({
      status: 'unknown',
      currentVersionCode: 141,
      reason: 'network-error',
      httpStatus: null,
    });
  });

  it('JSON malformé = unknown/invalid-response', async () => {
    const fetchFn: UpdateFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    }));
    const result = await checkForUpdate(141, { fetchFn });
    expect(result).toMatchObject({ status: 'unknown', reason: 'invalid-response' });
  });

  it('payload de forme inattendue = unknown/invalid-response', async () => {
    for (const payload of [null, 'texte', 42, []]) {
      const result = await checkForUpdate(141, { fetchFn: fetchReturning(payload) });
      expect(result).toMatchObject({ status: 'unknown', reason: 'invalid-response' });
    }
  });

  it('asset absent sur une Release plus récente = unknown/missing-asset', async () => {
    const payload = releasePayload(142, { assets: [] });
    const result = await checkForUpdate(141, { fetchFn: fetchReturning(payload) });
    expect(result).toMatchObject({ status: 'unknown', reason: 'missing-asset' });
  });

  it('asset absent mais Release pas plus récente = à jour quand même', async () => {
    const payload = releasePayload(142, { assets: [] });
    const result = await checkForUpdate(142, { fetchFn: fetchReturning(payload) });
    expect(result.status).toBe('up-to-date');
    if (result.status === 'up-to-date') expect(result.latest.downloadUrl).toBeNull();
  });

  it('versionCode illisible (tag et asset hors convention) = unknown/unreadable-version', async () => {
    const payload = releasePayload(142, {
      tag_name: 'v1.0',
      assets: [{ name: 'app-release.apk', browser_download_url: 'https://example.com/a.apk' }],
    });
    const result = await checkForUpdate(141, { fetchFn: fetchReturning(payload) });
    expect(result).toMatchObject({ status: 'unknown', reason: 'unreadable-version' });
  });

  it('tag illisible mais asset lisible : repli sur le nom de l’asset', async () => {
    const payload = releasePayload(142, { tag_name: 'release-manuelle' });
    const result = await checkForUpdate(141, { fetchFn: fetchReturning(payload) });
    expect(result.status).toBe('available');
    if (result.status === 'available') expect(result.latest.versionCode).toBe(142);
  });

  it('tag et asset discordants = unknown/version-mismatch, rien de proposé', async () => {
    const payload = releasePayload(142, {
      assets: [
        {
          name: 'Vmi3-141.apk',
          browser_download_url: 'https://example.com/Vmi3-141.apk',
        },
      ],
    });
    const result = await checkForUpdate(140, { fetchFn: fetchReturning(payload) });
    expect(result).toMatchObject({ status: 'unknown', reason: 'version-mismatch' });
  });

  it('asset unique au nom hors convention : le tag fait foi', async () => {
    const payload = releasePayload(142, {
      assets: [
        { name: 'app-release.apk', browser_download_url: 'https://example.com/app-release.apk' },
      ],
    });
    const result = await checkForUpdate(141, { fetchFn: fetchReturning(payload) });
    expect(result.status).toBe('available');
    if (result.status === 'available') {
      expect(result.latest.versionCode).toBe(142);
      expect(result.latest.assetName).toBe('app-release.apk');
    }
  });

  it('URL de téléchargement non-https ignorée = missing-asset si plus récente', async () => {
    const payload = releasePayload(142, {
      assets: [
        { name: 'Vmi3-142.apk', browser_download_url: 'http://example.com/Vmi3-142.apk' },
      ],
    });
    const result = await checkForUpdate(141, { fetchFn: fetchReturning(payload) });
    expect(result).toMatchObject({ status: 'unknown', reason: 'missing-asset' });
  });

  it('brouillon ou pré-release jamais proposés', async () => {
    for (const overrides of [{ draft: true }, { prerelease: true }]) {
      const result = await checkForUpdate(141, {
        fetchFn: fetchReturning(releasePayload(142, overrides)),
      });
      expect(result).toMatchObject({ status: 'unknown', reason: 'invalid-response' });
    }
  });

  it('versionCode courant invalide : unknown sans appel réseau', async () => {
    const fetchFn = fetchReturning(releasePayload(142));
    for (const current of [0, -1, 1.5, Number.NaN]) {
      const result = await checkForUpdate(current, { fetchFn });
      expect(result).toMatchObject({ status: 'unknown', reason: 'invalid-current-version' });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('champs optionnels absents ou vides normalisés à null', async () => {
    const payload = releasePayload(142, {
      name: '  ',
      body: null,
      published_at: 'pas-une-date',
      html_url: 'pas-une-url',
    });
    const result = await checkForUpdate(141, { fetchFn: fetchReturning(payload) });
    expect(result.status).toBe('available');
    if (result.status === 'available') {
      expect(result.latest.name).toBeNull();
      expect(result.latest.notes).toBeNull();
      expect(result.latest.publishedAt).toBeNull();
      expect(result.latest.releaseUrl).toBeNull();
    }
  });
});

describe('parseLatestRelease', () => {
  it('choisit l’asset concordant parmi plusieurs', () => {
    const parsed = parseLatestRelease(
      releasePayload(142, {
        assets: [
          { name: 'notes.txt', browser_download_url: 'https://example.com/notes.txt' },
          { name: 'Vmi3-142.apk', browser_download_url: 'https://example.com/Vmi3-142.apk' },
        ],
      }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.latest.downloadUrl).toBe('https://example.com/Vmi3-142.apk');
  });

  it('assets malformés ignorés sans exception', () => {
    const parsed = parseLatestRelease(
      releasePayload(142, { assets: [null, 'x', { name: 42 }, {}] }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.latest.versionCode).toBe(142);
      expect(parsed.latest.downloadUrl).toBeNull();
    }
  });
});
