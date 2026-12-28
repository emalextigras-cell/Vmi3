/**
 * Mise à jour intégrée (APK Android) : comparaison du `versionCode`
 * installé avec la dernière Release GitHub du dépôt public.
 *
 * Convention attendue si une Release est publiée manuellement : tag
 * `vmi3-<versionCode>` et asset `Vmi3-<versionCode>.apk`. Aucun
 * workflow présent dans ce dépôt ne construit, ne signe ni ne publie
 * l'APK à chaque push ; docs/workflow-apk-github-actions.md décrit
 * une proposition, pas une chaîne en vigueur prouvée ici. Le
 * `versionCode` est lisible dans le tag et dans le nom de l'asset ;
 * les deux doivent concorder pour proposer un téléchargement.
 *
 * Module pur et défensif : aucune exception ne sort de `checkForUpdate`.
 * Réseau coupé, aucune Release publiée (404), JSON malformé, asset absent
 * ou version illisible donnent un résultat `unknown` propre, que l'UI peut
 * afficher comme « vérification impossible » sans bloquer l'application.
 * Le téléchargement et l'installation de l'APK restent du ressort de l'UI
 * (ouverture de `downloadUrl` dans le navigateur / l'installeur Android).
 */

/** Dernière Release publiée du dépôt (exclut brouillons et pré-releases). */
export const LATEST_RELEASE_URL =
  'https://api.github.com/repos/emalextigras-cell/Vmi3/releases/latest';

/** Tag de Release pour un versionCode donné : `vmi3-<versionCode>`. */
export function releaseTagForVersionCode(versionCode: number): string {
  return `vmi3-${versionCode}`;
}

/** Nom de l'asset APK pour un versionCode donné : `Vmi3-<versionCode>.apk`. */
export function apkAssetNameForVersionCode(versionCode: number): string {
  return `Vmi3-${versionCode}.apk`;
}

function parseVersionCodeDigits(digits: string): number | null {
  const value = Number(digits);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

/** Extrait le versionCode d'un tag `vmi3-<versionCode>`, sinon `null`. */
export function versionCodeFromTag(tag: unknown): number | null {
  if (typeof tag !== 'string') return null;
  const match = /^vmi3-(\d+)$/i.exec(tag.trim());
  return match?.[1] === undefined ? null : parseVersionCodeDigits(match[1]);
}

/** Extrait le versionCode d'un nom d'asset `Vmi3-<versionCode>.apk`. */
export function versionCodeFromAssetName(name: unknown): number | null {
  if (typeof name !== 'string') return null;
  const match = /^vmi3-(\d+)\.apk$/i.exec(name.trim());
  return match?.[1] === undefined ? null : parseVersionCodeDigits(match[1]);
}

/** Informations d'une Release, une fois son versionCode établi. */
export interface LatestReleaseInfo {
  /** versionCode de la Release (tag et asset concordants, ou l'un des deux). */
  versionCode: number;
  /** Tag GitHub brut (`vmi3-<versionCode>`), `null` si absent/illisible. */
  tag: string | null;
  /** Titre de la Release, `null` si absent. */
  name: string | null;
  /** Notes de version (corps de la Release), `null` si absentes/vides. */
  notes: string | null;
  /** Date de publication ISO 8601 telle que renvoyée par GitHub. */
  publishedAt: string | null;
  /** Page web de la Release (https), `null` si absente/invalide. */
  releaseUrl: string | null;
  /** Nom de l'asset APK retenu, `null` si aucun asset utilisable. */
  assetName: string | null;
  /** URL de téléchargement direct de l'APK (https), `null` si absent. */
  downloadUrl: string | null;
}

/** Release dont l'APK est téléchargeable : URLs garanties présentes. */
export interface DownloadableReleaseInfo extends LatestReleaseInfo {
  assetName: string;
  downloadUrl: string;
}

export type UpdateUnknownReason =
  /** versionCode courant invalide (≤ 0, non entier…) : aucun appel réseau. */
  | 'invalid-current-version'
  /** 404 : aucune Release publiée pour l'instant. */
  | 'no-release'
  /** Réponse HTTP d'erreur autre que 404 (403 rate-limit, 5xx…). */
  | 'http-error'
  /** fetch a rejeté : hors-ligne, DNS, abort… */
  | 'network-error'
  /** Corps illisible : JSON malformé, forme inattendue, brouillon… */
  | 'invalid-response'
  /** Ni le tag ni l'asset ne portent un versionCode lisible. */
  | 'unreadable-version'
  /** Tag et asset annoncent des versionCodes différents : on ne propose rien. */
  | 'version-mismatch'
  /** Release plus récente mais sans asset APK téléchargeable. */
  | 'missing-asset';

export type UpdateCheckResult =
  | {
      status: 'up-to-date';
      currentVersionCode: number;
      /** Dernière Release connue (≤ version installée, asset optionnel). */
      latest: LatestReleaseInfo;
    }
  | {
      status: 'available';
      currentVersionCode: number;
      /** Release plus récente, APK téléchargeable via `latest.downloadUrl`. */
      latest: DownloadableReleaseInfo;
    }
  | {
      status: 'unknown';
      currentVersionCode: number;
      reason: UpdateUnknownReason;
      /** Statut HTTP quand il y en a un (404, 403, 5xx…), sinon `null`. */
      httpStatus: number | null;
    };

/** Réponse minimale attendue du fetch injecté (compatible `Response`). */
export interface UpdateFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

/** Signature minimale de fetch, injectable pour les tests. */
export type UpdateFetch = (
  url: string,
  init?: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    cache?: 'no-store';
  },
) => Promise<UpdateFetchResponse>;

export interface CheckForUpdateOptions {
  /** fetch à utiliser (défaut : le `fetch` global). */
  fetchFn?: UpdateFetch;
  /** URL de l'endpoint « dernière Release » (défaut : `LATEST_RELEASE_URL`). */
  url?: string;
  /** Signal d'annulation optionnel, combiné avec le délai maximal. */
  signal?: AbortSignal;
  /** Délai maximal de vérification, 10 s par défaut. */
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function httpsUrl(value: unknown): string | null {
  const text = trimmedString(value);
  if (text === null) return null;
  try {
    return new URL(text).protocol === 'https:' ? text : null;
  } catch {
    return null;
  }
}

function isoDate(value: unknown): string | null {
  const text = trimmedString(value);
  if (text === null || Number.isNaN(Date.parse(text))) return null;
  return text;
}

interface ApkAsset {
  name: string;
  downloadUrl: string;
  /** versionCode lu dans le nom, `null` si le nom ne suit pas la convention. */
  versionCode: number | null;
}

/** Assets `.apk` téléchargeables (nom + URL https) d'un payload Release. */
function apkAssets(payload: Record<string, unknown>): ApkAsset[] {
  if (!Array.isArray(payload.assets)) return [];
  const assets: ApkAsset[] = [];
  for (const raw of payload.assets) {
    if (!isRecord(raw)) continue;
    const name = trimmedString(raw.name);
    const downloadUrl = httpsUrl(raw.browser_download_url);
    if (name === null || downloadUrl === null) continue;
    if (!name.toLowerCase().endsWith('.apk')) continue;
    assets.push({ name, downloadUrl, versionCode: versionCodeFromAssetName(name) });
  }
  return assets;
}

type ParsedRelease =
  | { ok: true; latest: LatestReleaseInfo }
  | { ok: false; reason: UpdateUnknownReason };

/**
 * Parse défensif d'un payload « Release » de l'API GitHub. Ne lève jamais.
 * Le versionCode vient du tag, recoupé avec le nom de l'asset quand les
 * deux sont lisibles ; à défaut de tag lisible, celui de l'asset suffit.
 */
export function parseLatestRelease(payload: unknown): ParsedRelease {
  if (!isRecord(payload)) return { ok: false, reason: 'invalid-response' };
  // /releases/latest exclut déjà brouillons et pré-releases ; si le payload
  // en annonce un quand même, on ne propose rien.
  if (payload.draft === true || payload.prerelease === true) {
    return { ok: false, reason: 'invalid-response' };
  }

  const tag = trimmedString(payload.tag_name);
  const tagVersionCode = versionCodeFromTag(tag);
  const assets = apkAssets(payload);
  const codedAssets = assets.filter(
    (asset): asset is ApkAsset & { versionCode: number } => asset.versionCode !== null,
  );

  let versionCode: number | null;
  let asset: ApkAsset | null;
  if (tagVersionCode !== null) {
    versionCode = tagVersionCode;
    asset = codedAssets.find((candidate) => candidate.versionCode === tagVersionCode) ?? null;
    if (asset === null && codedAssets.length > 0) {
      // Un APK est joint mais annonce un autre versionCode que le tag :
      // incohérence de publication, on ne propose pas de téléchargement.
      return { ok: false, reason: 'version-mismatch' };
    }
    if (asset === null && assets.length === 1) {
      // Unique APK au nom hors convention : le tag fait foi.
      asset = assets[0] ?? null;
    }
  } else if (codedAssets.length > 0) {
    // Tag illisible : repli sur l'asset au versionCode le plus élevé.
    const chosen = codedAssets.reduce((best, candidate) =>
      candidate.versionCode > best.versionCode ? candidate : best,
    );
    asset = chosen;
    versionCode = chosen.versionCode;
  } else {
    return { ok: false, reason: 'unreadable-version' };
  }

  return {
    ok: true,
    latest: {
      versionCode,
      tag,
      name: trimmedString(payload.name),
      notes: trimmedString(payload.body),
      publishedAt: isoDate(payload.published_at),
      releaseUrl: httpsUrl(payload.html_url),
      assetName: asset?.name ?? null,
      downloadUrl: asset?.downloadUrl ?? null,
    },
  };
}

/**
 * Vérifie si une Release plus récente que `currentVersionCode` existe.
 * Ne lève jamais : tout échec devient `{ status: 'unknown', reason }`.
 */
export async function checkForUpdate(
  currentVersionCode: number,
  options: CheckForUpdateOptions = {},
): Promise<UpdateCheckResult> {
  const unknown = (
    reason: UpdateUnknownReason,
    httpStatus: number | null = null,
  ): UpdateCheckResult => ({
    status: 'unknown',
    currentVersionCode,
    reason,
    httpStatus,
  });

  if (!Number.isSafeInteger(currentVersionCode) || currentVersionCode <= 0) {
    return unknown('invalid-current-version');
  }

  const fetchFn: UpdateFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const abortFromCaller = (): void => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: UpdateFetchResponse;
  try {
    response = await fetchFn(options.url ?? LATEST_RELEASE_URL, {
      // Jamais de réponse cachée : une Release publiée après l'ouverture
      // de l'app doit être vue à la vérification suivante.
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: controller.signal,
    });
  } catch {
    return unknown('network-error');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abortFromCaller);
  }

  if (!response.ok) {
    return unknown(response.status === 404 ? 'no-release' : 'http-error', response.status);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return unknown('invalid-response', response.status);
  }

  const parsed = parseLatestRelease(payload);
  if (!parsed.ok) return unknown(parsed.reason, response.status);

  const { latest } = parsed;
  if (latest.versionCode <= currentVersionCode) {
    return { status: 'up-to-date', currentVersionCode, latest };
  }
  if (latest.assetName === null || latest.downloadUrl === null) {
    return unknown('missing-asset', response.status);
  }
  return {
    status: 'available',
    currentVersionCode,
    latest: { ...latest, assetName: latest.assetName, downloadUrl: latest.downloadUrl },
  };
}

/**
 * Message utilisateur explicite pour un résultat de vérification :
 * jamais un « vérification impossible » générique sans cause, et le
 * build installé est toujours nommé quand il est connu.
 */
export function updateCheckMessage(result: UpdateCheckResult): string {
  if (result.status === 'available') {
    return `Mise à jour ${result.latest.versionCode} disponible `
      + `(installée : ${result.currentVersionCode}).`;
  }
  if (result.status === 'up-to-date') {
    return `Application à jour : build installé ${result.currentVersionCode}, `
      + `dernière version publiée ${result.latest.versionCode}.`;
  }
  const causes: Record<UpdateUnknownReason, string> = {
    'invalid-current-version':
      'build installé illisible, vérification impossible',
    'no-release': 'aucune version publiée trouvée sur GitHub',
    'http-error': `GitHub a répondu une erreur HTTP ${result.httpStatus ?? '?'}`,
    'network-error': 'réseau injoignable (hors-ligne ou DNS)',
    'invalid-response': 'réponse GitHub illisible',
    'unreadable-version': 'version publiée illisible dans la Release GitHub',
    'version-mismatch': 'Release GitHub incohérente (tag et fichier différents)',
    'missing-asset': 'version publiée sans fichier APK téléchargeable',
  };
  const installed = result.currentVersionCode > 0
    ? ` (build installé ${result.currentVersionCode})` : '';
  return `Vérification de mise à jour impossible : ${causes[result.reason]}${installed}. `
    + 'Réessaie avec le bouton ci-dessus.';
}
