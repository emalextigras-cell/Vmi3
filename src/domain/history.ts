/**
 * Historique VMI côté domaine : validation des lignes datées, déduplication,
 * politique de rétention, ancien format localStorage et export CSV.
 * Le stockage durable vit dans IndexedDB (voir storage.ts, migration
 * incluse) ; ce module ne connaît que le format hérité `vmi3-history-v1`,
 * conservé comme source de migration et secours d'écriture.
 * Port typé de bluetooth-history-row.js et de la logique de borne de
 * sync.js (Vmi2), vérifiés contre la capture VMI+.
 */

export interface HistoryRow {
  /** Clé de déduplication : date brute + compteur de jours (colonne 12). */
  key: string;
  /** Date brute JJ/MM/AAAA hh:mm:ss telle que reçue. */
  date: string;
  /** Horodatage local parsé (ms), pour tri et résumé. */
  timestamp: number;
  /** Ligne CSV brute complète. */
  line: string;
  /** true si reçue pendant un transfert non certifié complet (lacunes). */
  partial: boolean;
  /**
   * Partielle prouvée absente du tampon VMI par une traversée complète
   * propre (14/12/2026 : 24 partielles après un transfert 0 incident,
   * 800 certifiées) : elle ne se certifiera jamais, le tampon a tourné.
   * Conservée en local comme relevé, mais elle ne désarme plus l'arrêt
   * anticipé. Absent/false = partielle encore récupérable.
   */
  abandoned?: boolean;
}

export interface HistoryStore {
  header: string | null;
  rows: HistoryRow[];
}

/**
 * Politique de rétention de l'historique BLE (IndexedDB).
 *
 * Chiffres : une ligne stockée pèse ~461 octets (mesuré sur l'ancien
 * format localStorage, ligne CSV brute + clé/date/timestamp). Le plafond
 * de 50 000 relevés représente donc ~23 Mo — très en dessous du quota
 * IndexedDB d'Android/Chrome (une fraction du disque, en Go), et borne
 * la mémoire de l'app, qui charge tout l'historique pour les analyses.
 * À ~29 relevés/jour (800 relevés du 15/11 au 13/12/2026), 50 000
 * relevés couvrent plus de 4 ans ; l'alerte à 45 000 (90 %) laisse
 * environ 6 mois pour exporter puis effacer manuellement.
 *
 * C'est un plafond SOUPLE, volontairement : aucune purge automatique,
 * jamais. Au-delà du plafond, l'app continue d'enregistrer (refuser les
 * nouvelles lignes perdrait les relevés les plus récents, les plus
 * utiles, pendant que le tampon VMI ~800 continue de tourner) et prévient
 * à chaque transfert et dans les onglets Historique/Données, en proposant
 * l'export. Seul l'effacement manuel confirmé par l'utilisateur supprime.
 */
export const HISTORY_MAX_ROWS = 50_000;
export const HISTORY_WARN_ROWS = 45_000;

export type HistoryRetentionLevel = 'ok' | 'warning' | 'full';

export function historyRetentionLevel(
  count: number,
  maxRows: number = HISTORY_MAX_ROWS,
  warnRows: number = Math.floor(maxRows * 0.9),
): HistoryRetentionLevel {
  if (count >= maxRows) return 'full';
  if (count >= warnRows) return 'warning';
  return 'ok';
}

/** Valide une ligne datée (date réelle + compteur de jours entier ≥ 0). */
export function parseHistoryRow(line: string): Omit<HistoryRow, 'partial'> | null {
  const fields = line.split(';');
  if (fields.length < 12) return null;
  const match = (fields[0] ?? '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [, dd, mm, yyyy, hh, min, ss] = match;
  const date = new Date(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(min), Number(ss));
  if (date.getFullYear() !== Number(yyyy) || date.getMonth() !== Number(mm) - 1
    || date.getDate() !== Number(dd) || date.getHours() !== Number(hh)
    || date.getMinutes() !== Number(min) || date.getSeconds() !== Number(ss)) return null;
  const counterRaw = (fields[11] ?? '').trim().replace(',', '.');
  const counter = Number(counterRaw);
  if (!counterRaw || !Number.isInteger(counter) || counter < 0) return null;
  return {
    key: `${fields[0]}|${counter}`,
    date: fields[0] ?? '',
    timestamp: date.getTime(),
    line,
  };
}

/**
 * Valide/normalise une ligne relue d'un stockage (localStorage hérité ou
 * IndexedDB) : les champs essentiels (clé, ligne, timestamp fini) sont
 * exigés, `date`/`partial` absents sont reconstruits sans perte. Retourne
 * null si la ligne est inexploitable — l'appelant compte ces entrées et,
 * pour la migration, conserve alors la source intacte.
 */
export function normalizeHistoryRow(value: unknown): HistoryRow | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Partial<HistoryRow>;
  if (typeof row.key !== 'string' || row.key.length === 0) return null;
  if (typeof row.line !== 'string' || row.line.length === 0) return null;
  if (typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp)) return null;
  return {
    key: row.key,
    date: typeof row.date === 'string' && row.date.length > 0
      ? row.date
      : (row.line.split(';')[0] ?? ''),
    timestamp: row.timestamp,
    line: row.line,
    partial: row.partial === true,
    ...(row.partial === true && row.abandoned === true ? { abandoned: true } : {}),
  };
}

/**
 * Fusionne des lignes reçues : déduplication par clé, une ligne complète
 * remplace sa version partielle, tri décroissant (plus récent d'abord,
 * comme le flux VMI). Retourne le nombre de nouvelles lignes.
 */
export function mergeHistoryRows(store: HistoryStore, incoming: HistoryRow[]): number {
  const byKey = new Map(store.rows.map((r) => [r.key, r]));
  let added = 0;
  for (const row of incoming) {
    const existing = byKey.get(row.key);
    if (!existing) { byKey.set(row.key, row); added++; }
    else if (existing.partial && !row.partial) byKey.set(row.key, row);
    // Abandonnée <-> partielle reçue à nouveau : le dernier état prouvé
    // gagne (reçue = encore dans le tampon ; abandonnée = prouvée absente).
    else if (existing.partial && row.partial
      && Boolean(existing.abandoned) !== Boolean(row.abandoned)) {
      byKey.set(row.key, row);
    }
  }
  store.rows = [...byKey.values()].sort((a, b) => b.timestamp - a.timestamp);
  return added;
}

/**
 * Clés déjà connues localement, partielles comprises : borne d'arrêt
 * anticipé dès que le transfert (ordre décroissant) recouvre des dates
 * déjà présentes, même si le transfert précédent avait des lacunes
 * (exigence Alexis 13/12/2026 : ne pas retélécharger ce qu'on connaît).
 * La clé inclut date + compteur, donc les dates 2018 reconstruites ne
 * créent pas de faux recouvrement.
 */
export function baselineKeys(store: HistoryStore): Set<string> {
  return new Set(store.rows.map((r) => r.key));
}

/** Export CSV : en-tête + lignes, séparateur ; et virgules décimales d'origine. */
export function historyToCsv(store: HistoryStore): string {
  // L'en-tête VMI compte plus de colonnes que les lignes (125 vs 122
  // constatées le 13/12/2026) : aligner sur la largeur des données.
  let header = store.header;
  if (header && store.rows.length > 0) {
    const width = store.rows[0]!.line.split(';').length;
    const cols = header.split(';');
    if (cols.length > width) header = cols.slice(0, width).join(';');
  }
  const lines = header ? [header] : [];
  for (const row of store.rows) lines.push(row.line);
  return `${lines.join('\r\n')}\r\n`;
}

// --- Ancien format localStorage (source de migration + secours) ---

export const LEGACY_HISTORY_KEY = 'vmi3-history-v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export function defaultLegacyStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch { return null; }
}

export interface LegacyHistoryRead {
  /** Une valeur est présente sous la clé héritée (même corrompue). */
  present: boolean;
  /** Lignes valides dédupliquées (complète préférée à partielle) + en-tête. */
  store: HistoryStore;
  /** Entrées inexploitables écartées : > 0 interdit de supprimer la source. */
  invalidEntries: number;
  /** JSON illisible ou forme inattendue : source à conserver telle quelle. */
  corrupt: boolean;
}

/**
 * Lit l'ancien historique localStorage sans jamais le modifier.
 * Contrairement à l'ancien loadHistory (qui rendait un historique vide en
 * silence sur JSON corrompu), toute anomalie est comptée et signalée :
 * la migration ne supprimera la clé que si tout a été transféré.
 */
export function readLegacyHistory(
  storage: StorageLike | null = defaultLegacyStorage(),
): LegacyHistoryRead {
  const empty: HistoryStore = { header: null, rows: [] };
  if (!storage) return { present: false, store: empty, invalidEntries: 0, corrupt: false };
  let raw: string | null;
  try {
    raw = storage.getItem(LEGACY_HISTORY_KEY);
  } catch {
    return { present: false, store: empty, invalidEntries: 0, corrupt: true };
  }
  if (raw === null) return { present: false, store: empty, invalidEntries: 0, corrupt: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { present: true, store: empty, invalidEntries: 0, corrupt: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { present: true, store: empty, invalidEntries: 0, corrupt: true };
  }
  const candidate = parsed as Partial<HistoryStore>;
  let invalidEntries = 0;
  let header: string | null = null;
  if (typeof candidate.header === 'string') header = candidate.header;
  else if (candidate.header !== null && candidate.header !== undefined) invalidEntries++;
  const rows: HistoryRow[] = [];
  if (Array.isArray(candidate.rows)) {
    for (const entry of candidate.rows) {
      const row = normalizeHistoryRow(entry);
      if (row) rows.push(row);
      else invalidEntries++;
    }
  } else if (candidate.rows !== undefined) {
    invalidEntries++;
  }
  const store: HistoryStore = { header, rows: [] };
  mergeHistoryRows(store, rows);
  return { present: true, store, invalidEntries, corrupt: false };
}

/**
 * Écriture de secours dans l'ancien format, uniquement si IndexedDB a
 * refusé une sauvegarde : le prochain lancement fusionnera cette copie
 * dans IndexedDB (migration idempotente) puis supprimera la clé.
 * setItem est tout-ou-rien : en cas de quota dépassé, l'ancienne valeur
 * reste en place. Retourne false si le secours a lui aussi échoué.
 */
export function writeLegacyHistory(
  store: HistoryStore,
  storage: StorageLike | null = defaultLegacyStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(LEGACY_HISTORY_KEY, JSON.stringify(store));
    return true;
  } catch { return false; }
}

/** Supprime la clé héritée ; false si impossible (à signaler, pas taire). */
export function removeLegacyHistory(
  storage: StorageLike | null = defaultLegacyStorage(),
): boolean {
  if (!storage?.removeItem) return false;
  try {
    storage.removeItem(LEGACY_HISTORY_KEY);
    return true;
  } catch { return false; }
}

/**
 * Marque abandonnées les lignes partielles absentes d'une traversée
 * complète propre du tampon (flood terminé sans lacune) : si elles
 * étaient encore dans le tampon, elles auraient été reçues. Elles sont
 * conservées en local, jamais supprimées ; seul leur pouvoir de
 * désarmer l'arrêt anticipé disparaît. Retourne les lignes marquées
 * (à persister). Ne jamais appeler après un arrêt anticipé, une
 * annulation ou un transfert lacunaire : l'absence n'y prouve rien.
 */
export function abandonAbsentPartials(
  store: HistoryStore, receivedKeys: ReadonlySet<string>,
): HistoryRow[] {
  const marked: HistoryRow[] = [];
  store.rows = store.rows.map((row) => {
    if (!row.partial || row.abandoned || receivedKeys.has(row.key)) return row;
    const abandoned = { ...row, abandoned: true };
    marked.push(abandoned);
    return abandoned;
  });
  return marked;
}

/** Partielles encore récupérables (non abandonnées) : seules elles désarment l'arrêt. */
export function activePartialCount(store: HistoryStore): number {
  return store.rows.filter((r) => r.partial && !r.abandoned).length;
}

/** Partielles abandonnées, conservées en local. */
export function abandonedPartialCount(store: HistoryStore): number {
  return store.rows.filter((r) => r.partial && r.abandoned).length;
}
