import { describe, expect, it } from 'vitest';
import {
  historyRetentionLevel, normalizeHistoryRow, parseHistoryRow,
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
