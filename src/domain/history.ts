/**
 * Historique VMI côté domaine : validation des lignes datées, déduplication,
 * stockage local et export CSV. Port typé de bluetooth-history-row.js et de
 * la logique de borne de sync.js (Vmi2), vérifiés contre la capture VMI+.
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
}

export interface HistoryStore {
  header: string | null;
  rows: HistoryRow[];
}

const STORAGE_KEY = 'vmi3-history-v1';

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

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch { return null; }
}

export function loadHistory(storage: StorageLike | null = defaultStorage()): HistoryStore {
  if (!storage) return { header: null, rows: [] };
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return { header: null, rows: [] };
    const parsed = JSON.parse(raw) as Partial<HistoryStore>;
    const rows = Array.isArray(parsed.rows)
      ? parsed.rows.filter((r): r is HistoryRow => !!r && typeof r.key === 'string'
        && typeof r.line === 'string' && typeof r.timestamp === 'number')
      : [];
    return { header: typeof parsed.header === 'string' ? parsed.header : null, rows };
  } catch { return { header: null, rows: [] }; }
}

export function saveHistory(store: HistoryStore, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(store));
    return true;
  } catch { return false; }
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
