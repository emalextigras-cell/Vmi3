import { describe, expect, it } from 'vitest';
import {
  abandonAbsentPartials, abandonedPartialCount, activePartialCount,
  historyRetentionLevel, mergeHistoryRows, normalizeHistoryRow, parseHistoryRow,
  readLegacyHistory, removeLegacyHistory, writeLegacyHistory,
  HISTORY_MAX_ROWS, HISTORY_WARN_ROWS, LEGACY_HISTORY_KEY,
  type HistoryStore, type StorageLike,
} from './history';

function stub(initial?: string): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(LEGACY_HISTORY_KEY, initial);
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

describe('politique de rétention', () => {
  it('seuils documentés : alerte à 45 000, plafond souple à 50 000', () => {
    expect(HISTORY_MAX_ROWS).toBe(50_000);
    expect(HISTORY_WARN_ROWS).toBe(45_000);
    expect(historyRetentionLevel(0)).toBe('ok');
    expect(historyRetentionLevel(HISTORY_WARN_ROWS - 1)).toBe('ok');
    expect(historyRetentionLevel(HISTORY_WARN_ROWS)).toBe('warning');
    expect(historyRetentionLevel(HISTORY_MAX_ROWS - 1)).toBe('warning');
    expect(historyRetentionLevel(HISTORY_MAX_ROWS)).toBe('full');
    expect(historyRetentionLevel(HISTORY_MAX_ROWS + 10_000)).toBe('full');
  });
});

describe('ancien format localStorage', () => {
  it('absent : rien à migrer, pas d’anomalie', () => {
    expect(readLegacyHistory(stub())).toEqual({
      present: false, store: { header: null, rows: [] },
      invalidEntries: 0, corrupt: false,
    });
    expect(readLegacyHistory(null).present).toBe(false);
  });

  it('JSON corrompu ou forme inattendue : signalé, jamais vidé en silence', () => {
    for (const raw of ['{oops', '"texte"', '[1,2]', '42']) {
      const read = readLegacyHistory(stub(raw));
      expect(read.present).toBe(true);
      expect(read.corrupt).toBe(true);
      expect(read.store.rows).toEqual([]);
    }
  });

  it('lignes valides dédupliquées et triées, invalides comptées', () => {
    const older = { ...parseHistoryRow('01/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;42;'), partial: true };
    const newer = { ...parseHistoryRow('02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;'), partial: false };
    const read = readLegacyHistory(stub(JSON.stringify({
      header: 'Date;Event',
      rows: [older, newer, older, { key: 'x' }, 'pas une ligne'],
    })));
    expect(read.corrupt).toBe(false);
    expect(read.invalidEntries).toBe(2);
    expect(read.store.header).toBe('Date;Event');
    expect(read.store.rows.map((r) => r.key)).toEqual([newer.key, older.key]);
  });

  it('en-tête non textuel compté comme anomalie, lignes conservées', () => {
    const row = { ...parseHistoryRow('01/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;42;'), partial: false };
    const read = readLegacyHistory(stub(JSON.stringify({ header: 42, rows: [row] })));
    expect(read.invalidEntries).toBe(1);
    expect(read.store.header).toBeNull();
    expect(read.store.rows).toHaveLength(1);
  });

  it('normalisation : date/partial absents reconstruits, essentiels exigés', () => {
    const row = normalizeHistoryRow({
      key: '01/01/2026 10:00:00|42',
      line: '01/01/2026 10:00:00;1;2',
      timestamp: 123,
    });
    expect(row?.date).toBe('01/01/2026 10:00:00');
    expect(row?.partial).toBe(false);
    expect(normalizeHistoryRow({ key: '', line: 'x', timestamp: 1 })).toBeNull();
    expect(normalizeHistoryRow({ key: 'x', line: 'y', timestamp: Number.NaN })).toBeNull();
    expect(normalizeHistoryRow(null)).toBeNull();
  });

  it('secours : écriture relisible, échecs signalés par false', () => {
    const storage = stub();
    const store: HistoryStore = {
      header: 'Date;Event',
      rows: [{ ...parseHistoryRow('01/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;42;')!, partial: false }],
    };
    expect(writeLegacyHistory(store, storage)).toBe(true);
    expect(readLegacyHistory(storage).store).toEqual(store);
    expect(removeLegacyHistory(storage)).toBe(true);
    expect(storage.data.has(LEGACY_HISTORY_KEY)).toBe(false);

    const quota: StorageLike = {
      getItem: () => null,
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('refusé'); },
    };
    expect(writeLegacyHistory(store, quota)).toBe(false);
    expect(removeLegacyHistory(quota)).toBe(false);
    expect(writeLegacyHistory(store, null)).toBe(false);
    expect(removeLegacyHistory(null)).toBe(false);
  });
});

describe('partielles abandonnées (plus dans le tampon)', () => {
  const row = (date: string, counter: number, partial: boolean, abandoned = false) => ({
    ...parseHistoryRow(`${date};1;2;3;4;5;6;7;8;9;10;${counter};`)!,
    partial, ...(abandoned ? { abandoned: true } : {}),
  });

  it('traversée complète propre : absente marquée et conservée, reçue et certifiée intactes', () => {
    const store: HistoryStore = { header: null, rows: [
      row('04/01/2026 10:00:00', 44, false),
      row('02/01/2026 10:00:00', 42, true),
      row('01/01/2026 10:00:00', 41, true),
    ] };
    const marked = abandonAbsentPartials(store, new Set([store.rows[1]!.key]));
    expect(marked).toHaveLength(1);
    expect(store.rows).toHaveLength(3); // aucune perte
    expect(activePartialCount(store)).toBe(1);
    expect(abandonedPartialCount(store)).toBe(1);
    // Idempotent : une seconde traversée ne remarque pas.
    expect(abandonAbsentPartials(store, new Set())).toHaveLength(1);
  });

  it('normalisation : abandoned seulement sur une partielle', () => {
    const base = { key: 'k', line: '01/01/2026 10:00:00;1', timestamp: 1 };
    expect(normalizeHistoryRow({ ...base, partial: true, abandoned: true })?.abandoned).toBe(true);
    expect(normalizeHistoryRow({ ...base, partial: false, abandoned: true })?.abandoned).toBeUndefined();
  });

  it('fusion : reçue à nouveau efface abandon, abandonnée remplace partielle', () => {
    const store: HistoryStore = { header: null, rows: [row('01/01/2026 10:00:00', 41, true, true)] };
    mergeHistoryRows(store, [row('01/01/2026 10:00:00', 41, true)]);
    expect(store.rows[0]?.abandoned).toBeUndefined();
    mergeHistoryRows(store, [row('01/01/2026 10:00:00', 41, true, true)]);
    expect(store.rows[0]?.abandoned).toBe(true);
    mergeHistoryRows(store, [row('01/01/2026 10:00:00', 41, false)]);
    expect(store.rows[0]?.partial).toBe(false);
  });
});
