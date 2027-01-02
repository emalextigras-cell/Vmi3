import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_HISTORY_KEY, parseHistoryRow,
  type HistoryRow, type HistoryStore, type StorageLike,
} from './history';
import type { VmiRecord } from './records';
import {
  appendClockJournalEntry, appendDecisionJournal, backupExportGate, base64ToBuffer, bufferToBase64, clearBleHistory,
  CLOCK_JOURNAL_INVALID_ORIGINAL_KEY, DECISION_JOURNAL_INVALID_ORIGINAL_KEY, getArchive, loadDecisionJournal, listArchives, loadBleHistory,
  loadClockJournal, loadClockJournalStrict, loadImportedRecords,
  mergeClockJournal, repairClockJournal, requestPersistentStorage, saveArchive,
  saveBleHistoryRows,
  saveImportedRecords, type SourceArchive,
} from './storage';

/**
 * Tests du stockage sans IndexedDB réel (absent en Node) : un faux
 * IndexedDB en mémoire fidèle au contrat utilisé par storage.ts —
 * open/upgrade, transactions multi-stores avec commit/abort (rollback
 * complet en cas d'échec, comme le vrai IndexedDB), get/put/delete/
 * clear/count/getAll, clonage structuré des valeurs. Les options sont
 * mutables pour simuler un échec puis un réessai sur la même base.
 */

interface FakeOptions {
  failOpen?: boolean;
  failRequests?: boolean;
  /** Stores dont toutes les requêtes échouent (échec partiel ciblé). */
  failStores?: Set<string>;
  /** Stores dont seules les écritures (put) échouent : lecture OK. */
  failPutStores?: Set<string>;
}

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;

  constructor(private readonly onSettle?: (ok: boolean) => void) {}

  succeed(result: T): this {
    this.result = result;
    queueMicrotask(() => {
      this.onsuccess?.();
      this.onSettle?.(true);
    });
    return this;
  }

  fail(error: Error): this {
    this.error = error;
    queueMicrotask(() => {
      this.onerror?.();
      this.onSettle?.(false);
    });
    return this;
  }
}

class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  private pending = 0;
  private finished = false;
  private failed = false;
  private readonly snapshot: Map<string, Map<unknown, unknown>>;

  constructor(private readonly db: FakeDb) {
    this.snapshot = new Map(
      [...db.stores].map(([name, data]) => [name, new Map(data)]));
  }

  objectStore(name: string): FakeStore {
    return new FakeStore(this.db, name, this);
  }

  begin(): void { this.pending++; }

  end(ok: boolean): void {
    this.pending--;
    if (!ok) this.failed = true;
    // Vérification différée d'un microtask : la continuation du code
    // qui awaitait cette requête peut émettre la suivante avant.
    queueMicrotask(() => this.maybeFinish());
  }

  request<T>(run: () => T, fail: boolean): FakeRequest<T> {
    this.begin();
    const request = new FakeRequest<T>((ok) => this.end(ok));
    if (fail) return request.fail(new Error('requête refusée (faux IndexedDB)'));
    try {
      return request.succeed(run());
    } catch (error) {
      return request.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  abort(): void {
    if (this.finished) return;
    this.finished = true;
    this.db.stores = this.snapshot;
    this.error = new Error('transaction annulée');
    queueMicrotask(() => this.onabort?.());
  }

  private maybeFinish(): void {
    if (this.finished || this.pending > 0) return;
    if (this.failed) { this.abort(); return; }
    this.finished = true;
    this.oncomplete?.();
  }
}

class FakeStore {
  constructor(
    private readonly db: FakeDb,
    private readonly name: string,
    private readonly tx: FakeTransaction,
  ) {}

  private get fail(): boolean {
    return this.db.options.failRequests === true
      || (this.db.options.failStores?.has(this.name) ?? false);
  }

  private data(): Map<unknown, unknown> {
    let store = this.db.stores.get(this.name);
    if (!store) {
      store = new Map();
      this.db.stores.set(this.name, store);
    }
    return store;
  }

  get(key: unknown): FakeRequest<unknown> {
    return this.tx.request(() => structuredClone(this.data().get(key)), this.fail);
  }

  put(value: unknown, key?: unknown): FakeRequest<unknown> {
    const fail = this.fail || (this.db.options.failPutStores?.has(this.name) ?? false);
    return this.tx.request(() => {
      const keyPath = this.db.keyPaths.get(this.name);
      const effectiveKey = key
        ?? (keyPath ? (value as Record<string, unknown>)[keyPath] : undefined);
      this.data().set(effectiveKey, structuredClone(value));
      return effectiveKey;
    }, fail);
  }

  delete(key: unknown): FakeRequest<undefined> {
    return this.tx.request(() => { this.data().delete(key); return undefined; }, this.fail);
  }

  clear(): FakeRequest<undefined> {
    return this.tx.request(() => { this.data().clear(); return undefined; }, this.fail);
  }

  count(): FakeRequest<number> {
    return this.tx.request(() => this.data().size, this.fail);
  }

  getAll(): FakeRequest<unknown[]> {
    return this.tx.request(
      () => [...this.data().values()].map((v) => structuredClone(v)), this.fail);
  }

  getAllKeys(): FakeRequest<unknown[]> {
    return this.tx.request(() => [...this.data().keys()], this.fail);
  }

  openCursor(): FakeRequest<FakeCursor | null> {
    this.tx.begin();
    const request = new FakeRequest<FakeCursor | null>();
    if (this.fail) {
      queueMicrotask(() => {
        request.onerror?.();
        this.tx.end(false);
      });
      // error doit être posé avant le microtask ci-dessus ne s'exécute.
      request.error = new Error('requête refusée (faux IndexedDB)');
      return request;
    }
    const values = [...this.data().values()];
    let index = 0;
    const fire = (): void => {
      queueMicrotask(() => {
        request.result = index < values.length
          ? {
              value: structuredClone(values[index]),
              continue: () => { index++; fire(); },
            }
          : null;
        request.onsuccess?.();
        if (request.result === null) this.tx.end(true);
      });
    };
    fire();
    return request;
  }
}

interface FakeCursor {
  value: unknown;
  continue: () => void;
}

class FakeDb {
  stores = new Map<string, Map<unknown, unknown>>();
  readonly keyPaths = new Map<string, string>();
  closed = false;
  onversionchange: (() => void) | null = null;

  constructor(readonly options: FakeOptions) {}

  readonly objectStoreNames = {
    contains: (name: string): boolean => this.stores.has(name),
  };

  createObjectStore(name: string, options?: { keyPath?: string }): Record<string, never> {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    if (options?.keyPath) this.keyPaths.set(name, options.keyPath);
    return {};
  }

  transaction(_stores: string | string[], _mode?: string): FakeTransaction {
    return new FakeTransaction(this);
  }

  close(): void {
    this.closed = true;
  }
}

interface FakeIndexedDb {
  db: FakeDb;
  options: FakeOptions;
  open: (name: string, version: number) => FakeRequest<FakeDb>;
}

function installFakeIndexedDb(options: FakeOptions = {}): FakeIndexedDb {
  const db = new FakeDb(options);
  const fake: FakeIndexedDb = {
    db,
    options,
    open: () => {
      const request = new FakeRequest<FakeDb>();
      if (options.failOpen) return request.fail(new Error('ouverture refusée'));
      request.result = db;
      queueMicrotask(() => {
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  vi.stubGlobal('indexedDB', fake as unknown as IDBFactory);
  return fake;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function record(t: number, overrides: Partial<VmiRecord> = {}): VmiRecord {
  return {
    t, rawDate: '13/12/2026 08:12:00', reconstructed: false,
    event: null, mode: 1, consRes: null, consHydroR: null, consTmax: null, seasonCode: null, systemStateCode: null, failureCode: null, speedCode: 2, airflow: 180, rpm: 900, pwm: 500,
    volume: 337, durationDays: 100, filterIndexPct: 10, motorPressure: 50, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null,
    outdoorTemp: 5, probeTemp: 20, probeHumidity: 40,
    incomingTemp: 6, incomingHumidity: 80,
    salonTemp: 20, salonHumidity: 50, source: 'import',
    ...overrides,
  };
}

function archive(sha256: string, importedAt: number): SourceArchive {
  return {
    sha256, fileName: `import-${sha256}.csv`, importedAt,
    size: 4, base64: bufferToBase64(new Uint8Array([1, 2, 3, 4]).buffer),
  };
}

describe('base64 (archives sources)', () => {
  it('vecteurs connus, paddings compris', () => {
    expect(bufferToBase64(new ArrayBuffer(0))).toBe('');
    expect(bufferToBase64(new Uint8Array([0]).buffer)).toBe('AA==');
    expect(bufferToBase64(new Uint8Array([0, 1]).buffer)).toBe('AAE=');
    expect(bufferToBase64(new Uint8Array([255, 254, 253]).buffer)).toBe('//79');
    expect([...new Uint8Array(base64ToBuffer('//79'))]).toEqual([255, 254, 253]);
    expect(base64ToBuffer('').byteLength).toBe(0);
  });

  it('aller-retour exact, toutes valeurs d’octet et frontières de chunk', () => {
    // bufferToBase64 découpe en chunks de 32 768 : tester autour.
    for (const size of [1, 2, 3, 255, 256, 32_767, 32_768, 32_769, 100_000]) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) % 256;
      const restored = new Uint8Array(base64ToBuffer(bufferToBase64(bytes.buffer)));
      expect(restored.length).toBe(size);
      // Comparaison octet à octet sans égalité profonde (lente sur 100 ko).
      let mismatches = 0;
      for (let i = 0; i < size; i++) if (restored[i] !== bytes[i]) mismatches++;
      expect(mismatches).toBe(0);
    }
    const all = new Uint8Array(256).map((_, i) => i);
    expect(new Uint8Array(base64ToBuffer(bufferToBase64(all.buffer)))).toEqual(all);
  });

  it('base64 invalide rejeté, pas silencieusement tronqué', () => {
    expect(() => base64ToBuffer('***')).toThrow();
    expect(() => base64ToBuffer('a')).toThrow();
  });
});

describe('relevés importés (IndexedDB simulé)', () => {
  it('aller-retour save/load, base vide au départ', async () => {
    installFakeIndexedDb();
    expect(await loadImportedRecords()).toMatchObject({ records: [], ok: true });
    const records = [record(1_000), record(2_000, { salonTemp: null })];
    expect(await saveImportedRecords(records)).toBe(true);
    expect(await loadImportedRecords()).toMatchObject({ records, ok: true });
    expect(await saveImportedRecords([])).toBe(true);
    expect(await loadImportedRecords()).toMatchObject({ records: [], ok: true });
  });

  it('validation à la restauration : les entrées corrompues sont écartées', async () => {
    const fake = installFakeIndexedDb();
    await saveImportedRecords([]); // crée les stores (upgrade)
    const valid = record(1_000);
    const valid2 = record(2_000);
    // Clé interne de storage.ts : on simule un contenu restauré/corrompu.
    fake.db.stores.get('kv')?.set('imported-records-v1', [
      valid,
      null,
      'pas un relevé',
      42,
      { t: '13/12/2026', rawDate: '13/12/2026', source: 'import' },
      { t: Number.NaN, rawDate: '13/12/2026', source: 'import' },
      { t: Number.POSITIVE_INFINITY, rawDate: '13/12/2026', source: 'import' },
      { t: 3_000, source: 'import' }, // rawDate manquant
      { t: 4_000, rawDate: '13/12/2026' }, // source manquante
      valid2,
    ]);
    expect(await loadImportedRecords()).toMatchObject({ records: [valid, valid2], ok: false });
  });

  it('valeur stockée non-tableau : liste vide, pas de crash', async () => {
    const fake = installFakeIndexedDb();
    await saveImportedRecords([]);
    fake.db.stores.get('kv')?.set('imported-records-v1', { corrompu: true });
    expect(await loadImportedRecords()).toMatchObject({ records: [], ok: false });
    fake.db.stores.get('kv')?.set('imported-records-v1', 'texte');
    expect(await loadImportedRecords()).toMatchObject({ records: [], ok: false });
  });
});

describe('archives sources (IndexedDB simulé)', () => {
  it('save/list/get : métadonnées sans base64, triées récentes d’abord', async () => {
    installFakeIndexedDb();
    expect(await listArchives()).toEqual({ ok: true, archives: [] });
    expect(await saveArchive(archive('aaa', 1_000))).toBe(true);
    expect(await saveArchive(archive('bbb', 3_000))).toBe(true);
    expect(await saveArchive(archive('ccc', 2_000))).toBe(true);

    const metas = (await listArchives()).archives;
    expect(metas.map((m) => m.sha256)).toEqual(['bbb', 'ccc', 'aaa']);
    for (const meta of metas) {
      expect(meta).not.toHaveProperty('base64');
      expect(meta.fileName).toBe(`import-${meta.sha256}.csv`);
    }

    const full = await getArchive('ccc');
    expect(full?.base64).toBe(archive('ccc', 2_000).base64);
    expect([...new Uint8Array(base64ToBuffer(full?.base64 ?? ''))]).toEqual([1, 2, 3, 4]);
    expect(await getArchive('inconnu')).toBeNull();
  });

  it('réenregistrer le même SHA remplace l’archive, sans doublon', async () => {
    installFakeIndexedDb();
    await saveArchive(archive('aaa', 1_000));
    await saveArchive({ ...archive('aaa', 5_000), fileName: 'nouveau.csv' });
    const metas = (await listArchives()).archives;
    expect(metas).toHaveLength(1);
    expect(metas[0]?.fileName).toBe('nouveau.csv');
    expect(metas[0]?.importedAt).toBe(5_000);
  });
});

describe('replis en cas d’échec IndexedDB', () => {
  it('ouverture refusée : valeurs vides et booléens false, jamais d’exception', async () => {
    installFakeIndexedDb({ failOpen: true });
    expect(await loadImportedRecords()).toMatchObject({ records: [], ok: false });
    expect(await saveImportedRecords([record(1_000)])).toBe(false);
    expect(await saveArchive(archive('aaa', 1_000))).toBe(false);
    expect(await listArchives()).toEqual({ ok: false, archives: [] });
    expect(await getArchive('aaa')).toBeNull();
  });

  it('requêtes refusées : mêmes replis', async () => {
    installFakeIndexedDb({ failRequests: true });
    expect(await loadImportedRecords()).toMatchObject({ records: [], ok: false });
    expect(await saveImportedRecords([record(1_000)])).toBe(false);
    expect(await saveArchive(archive('aaa', 1_000))).toBe(false);
    expect(await listArchives()).toEqual({ ok: false, archives: [] });
    expect(await getArchive('aaa')).toBeNull();
  });

  it('IndexedDB absent (Node, navigateur sans support) : mêmes replis', async () => {
    vi.stubGlobal('indexedDB', undefined);
    expect(await loadImportedRecords()).toMatchObject({ records: [], ok: false });
    expect(await saveImportedRecords([record(1_000)])).toBe(false);
    expect(await saveArchive(archive('aaa', 1_000))).toBe(false);
    expect(await listArchives()).toEqual({ ok: false, archives: [] });
    expect(await getArchive('aaa')).toBeNull();
  });
});

// --- Historique BLE : migration localStorage → IndexedDB ---

function historyRow(date: string, counter: number, partial = false): HistoryRow {
  const line = `${date};1;2;3;4;5;6;7;8;9;10;${counter};12;13`;
  const parsed = parseHistoryRow(line);
  if (!parsed) throw new Error(`ligne de test invalide : ${line}`);
  return { ...parsed, partial };
}

interface LegacyStub extends StorageLike {
  data: Map<string, string>;
  removeThrows: boolean;
}

function legacyStorage(initial?: HistoryStore | string): LegacyStub {
  const data = new Map<string, string>();
  if (initial !== undefined) {
    data.set(LEGACY_HISTORY_KEY,
      typeof initial === 'string' ? initial : JSON.stringify(initial));
  }
  const stub: LegacyStub = {
    data,
    removeThrows: false,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => {
      if (stub.removeThrows) throw new Error('suppression refusée');
      data.delete(key);
    },
  };
  return stub;
}

const HEADER = 'Date;Event;Vol;Temp';

describe('migration historique localStorage → IndexedDB', () => {
  it('premier chargement : toutes les lignes migrées, vérifiées, clé supprimée', async () => {
    installFakeIndexedDb();
    const rows = [
      historyRow('03/01/2026 10:00:00', 44),
      historyRow('02/01/2026 10:00:00', 43, true),
      historyRow('01/01/2026 10:00:00', 42),
    ];
    const legacy = legacyStorage({ header: HEADER, rows });

    const result = await loadBleHistory(legacy);
    expect(result.storageError).toBeNull();
    expect(result.migratedRows).toBe(3);
    expect(result.legacyKept).toBe(false);
    expect(result.store.header).toBe(HEADER);
    expect(result.store.rows.map((r) => r.key)).toEqual(rows.map((r) => r.key));
    expect(result.store.rows[1]?.partial).toBe(true);
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(false);

    // Idempotence : relancer ne duplique rien et ne signale rien.
    const again = await loadBleHistory(legacy);
    expect(again.storageError).toBeNull();
    expect(again.migratedRows).toBe(0);
    expect(again.store.rows).toHaveLength(3);
    expect(again.store.header).toBe(HEADER);
  });

  it('IndexedDB déjà peuplé + ancienne clé présente : union dédupliquée, puis suppression', async () => {
    installFakeIndexedDb();
    const known = historyRow('02/01/2026 10:00:00', 43);
    await saveBleHistoryRows([known], HEADER);
    // Crash après commit mais avant suppression, plus une ligne de secours.
    const legacy = legacyStorage({
      header: HEADER,
      rows: [known, historyRow('01/01/2026 10:00:00', 42)],
    });

    const result = await loadBleHistory(legacy);
    expect(result.storageError).toBeNull();
    expect(result.store.rows.map((r) => r.key)).toEqual([
      known.key, historyRow('01/01/2026 10:00:00', 42).key,
    ]);
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(false);
  });

  it('doublons dans la source : une seule ligne, la complète gagne, clé supprimée', async () => {
    installFakeIndexedDb();
    const partial = historyRow('02/01/2026 10:00:00', 43, true);
    const complete = historyRow('02/01/2026 10:00:00', 43, false);
    const legacy = legacyStorage({ header: HEADER, rows: [partial, complete, partial] });

    const result = await loadBleHistory(legacy);
    expect(result.storageError).toBeNull();
    expect(result.migratedRows).toBe(1);
    expect(result.store.rows).toHaveLength(1);
    expect(result.store.rows[0]?.partial).toBe(false);
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(false);
  });

  it('échec partiel : source intacte, lignes affichées, réessai sans doublon', async () => {
    const fake = installFakeIndexedDb({ failPutStores: new Set(['history']) });
    const rows = [historyRow('02/01/2026 10:00:00', 43), historyRow('01/01/2026 10:00:00', 42)];
    const legacy = legacyStorage({ header: HEADER, rows });
    const sourceBefore = legacy.data.get(LEGACY_HISTORY_KEY);

    const failed = await loadBleHistory(legacy);
    expect(failed.storageError).toContain('conservé intact');
    expect(failed.legacyKept).toBe(true);
    expect(failed.migratedRows).toBe(0);
    expect(failed.store.rows).toHaveLength(2); // union en mémoire, rien de perdu à l'écran
    expect(legacy.data.get(LEGACY_HISTORY_KEY)).toBe(sourceBefore);

    // Lancement suivant, IndexedDB réparé : migration complète, zéro doublon.
    fake.options.failPutStores = new Set();
    const retried = await loadBleHistory(legacy);
    expect(retried.storageError).toBeNull();
    expect(retried.migratedRows).toBe(2);
    expect(retried.store.rows).toHaveLength(2);
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(false);
  });

  it('JSON corrompu : source conservée telle quelle, erreur visible, IndexedDB servi', async () => {
    installFakeIndexedDb();
    await saveBleHistoryRows([historyRow('02/01/2026 10:00:00', 43)], HEADER);
    const legacy = legacyStorage('{pas du json');

    const result = await loadBleHistory(legacy);
    expect(result.storageError).toContain('corrompues');
    expect(result.legacyKept).toBe(true);
    expect(result.store.rows).toHaveLength(1);
    expect(legacy.data.get(LEGACY_HISTORY_KEY)).toBe('{pas du json');
  });

  it('entrées inexploitables : valides migrées, source conservée, pas de doublon au réessai', async () => {
    installFakeIndexedDb();
    const valid = historyRow('02/01/2026 10:00:00', 43);
    const legacy = legacyStorage(JSON.stringify({
      header: HEADER,
      rows: [valid, { key: 42 }, null, { key: 'x', line: 'y', timestamp: 'z' }],
    }));

    const result = await loadBleHistory(legacy);
    expect(result.storageError).toContain('Migration partielle');
    expect(result.legacyKept).toBe(true);
    expect(result.store.rows.map((r) => r.key)).toEqual([valid.key]);
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(true);

    const again = await loadBleHistory(legacy);
    expect(again.store.rows).toHaveLength(1);
    expect(again.legacyKept).toBe(true);
  });

  it('suppression de la clé impossible : données migrées, avertissement, réessai propre', async () => {
    installFakeIndexedDb();
    const legacy = legacyStorage({
      header: HEADER, rows: [historyRow('02/01/2026 10:00:00', 43)],
    });
    legacy.removeThrows = true;

    const result = await loadBleHistory(legacy);
    expect(result.storageError).toContain('n’a pas pu être supprimé');
    expect(result.legacyKept).toBe(true);
    expect(result.store.rows).toHaveLength(1);

    legacy.removeThrows = false;
    const again = await loadBleHistory(legacy);
    expect(again.storageError).toBeNull();
    expect(again.store.rows).toHaveLength(1);
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(false);
  });

  it('IndexedDB illisible : ancien format servi, rien supprimé ; sans source, erreur visible', async () => {
    installFakeIndexedDb({ failOpen: true });
    const legacy = legacyStorage({
      header: HEADER, rows: [historyRow('02/01/2026 10:00:00', 43)],
    });
    const withLegacy = await loadBleHistory(legacy);
    expect(withLegacy.storageError).toContain('illisible');
    expect(withLegacy.store.rows).toHaveLength(1);
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(true);

    const withoutLegacy = await loadBleHistory(legacyStorage());
    expect(withoutLegacy.storageError).toContain('illisible');
    expect(withoutLegacy.store.rows).toEqual([]);
  });

  it('aucune source : historique vide sans erreur', async () => {
    installFakeIndexedDb();
    const result = await loadBleHistory(legacyStorage());
    expect(result).toEqual({
      store: { header: null, rows: [] },
      storageError: null, migratedRows: 0, legacyKept: false,
    });
  });

  it('upgrade v1 → v2 : imports et archives préservés, store history ajouté', async () => {
    const fake = installFakeIndexedDb();
    // Base v1 existante : kv + archives, pas de store history.
    fake.db.createObjectStore('kv');
    fake.db.createObjectStore('archives', { keyPath: 'sha256' });
    fake.db.stores.get('kv')?.set('imported-records-v1', [record(1_000)]);
    fake.db.stores.get('archives')?.set('aaa', archive('aaa', 1_000));
    const legacy = legacyStorage({
      header: HEADER, rows: [historyRow('02/01/2026 10:00:00', 43)],
    });

    const result = await loadBleHistory(legacy);
    expect(result.storageError).toBeNull();
    expect(result.store.rows).toHaveLength(1);
    expect(await loadImportedRecords()).toMatchObject({ records: [record(1_000)], ok: true });
    expect((await listArchives()).archives.map((a) => a.sha256)).toEqual(['aaa']);
  });
});

describe('enregistrement et effacement de l’historique IndexedDB', () => {
  it('upsert dédupliqué : partielle promue, complète jamais rétrogradée, total exact', async () => {
    installFakeIndexedDb();
    const partial = historyRow('02/01/2026 10:00:00', 43, true);
    expect(await saveBleHistoryRows([partial], HEADER))
      .toMatchObject({ ok: true, total: 1, retention: 'ok' });

    const complete = historyRow('02/01/2026 10:00:00', 43, false);
    const other = historyRow('01/01/2026 10:00:00', 42);
    expect(await saveBleHistoryRows([complete, other], null))
      .toMatchObject({ ok: true, total: 2 });

    // Rejouer la partielle ne rétrograde pas la complète, ni ne duplique.
    expect(await saveBleHistoryRows([partial, other], null))
      .toMatchObject({ ok: true, total: 2 });
    const loaded = await loadBleHistory(legacyStorage());
    expect(loaded.store.rows).toHaveLength(2);
    expect(loaded.store.rows[0]?.partial).toBe(false);
    expect(loaded.store.header).toBe(HEADER);
  });

  it('upsert : marquage abandonnée persisté, ligne conservée', async () => {
    installFakeIndexedDb();
    const partial = historyRow('02/01/2026 10:00:00', 43, true);
    await saveBleHistoryRows([partial], HEADER);
    await saveBleHistoryRows([{ ...partial, abandoned: true }], null);
    const loaded = await loadBleHistory(legacyStorage());
    expect(loaded.store.rows).toHaveLength(1);
    expect(loaded.store.rows[0]?.partial).toBe(true);
    expect(loaded.store.rows[0]?.abandoned).toBe(true);
  });

  it('échec d’écriture : ok=false, données précédentes intactes (rollback)', async () => {
    const fake = installFakeIndexedDb();
    await saveBleHistoryRows([historyRow('02/01/2026 10:00:00', 43)], HEADER);
    fake.options.failStores = new Set(['history']);

    const failed = await saveBleHistoryRows(
      [historyRow('03/01/2026 10:00:00', 44)], 'Autre;En-tête');
    expect(failed.ok).toBe(false);
    expect(failed.storageError).toContain('échoué');

    fake.options.failStores = new Set();
    const loaded = await loadBleHistory(legacyStorage());
    expect(loaded.store.rows).toHaveLength(1);
    expect(loaded.store.header).toBe(HEADER);
  });

  it('plafond souple : alerte à 90 %, au-delà on enregistre quand même, rien de purgé', async () => {
    installFakeIndexedDb();
    const rows = Array.from({ length: 12 }, (_, i) => historyRow(
      `${String(i + 1).padStart(2, '0')}/01/2026 10:00:00`, 42 + i));
    // Plafond injecté de 10 (alerte dès 9) pour tester sans 50 000 lignes.
    expect(await saveBleHistoryRows(rows.slice(0, 8), HEADER, { maxRows: 10 }))
      .toMatchObject({ ok: true, total: 8, retention: 'ok' });
    expect(await saveBleHistoryRows(rows.slice(8, 9), null, { maxRows: 10 }))
      .toMatchObject({ ok: true, total: 9, retention: 'warning' });
    expect(await saveBleHistoryRows(rows.slice(9), null, { maxRows: 10 }))
      .toMatchObject({ ok: true, total: 12, retention: 'full' });

    const loaded = await loadBleHistory(legacyStorage());
    expect(loaded.store.rows).toHaveLength(12); // aucune purge silencieuse
  });

  it('effacement : lignes et en-tête supprimés ; échec signalé, lignes conservées', async () => {
    const fake = installFakeIndexedDb();
    await saveBleHistoryRows([historyRow('02/01/2026 10:00:00', 43)], HEADER);

    fake.options.failStores = new Set(['history']);
    const failed = await clearBleHistory();
    expect(failed.ok).toBe(false);
    expect(failed.storageError).toContain('conservées');
    fake.options.failStores = new Set();
    expect((await loadBleHistory(legacyStorage())).store.rows).toHaveLength(1);

    expect(await clearBleHistory()).toEqual({ ok: true, storageError: null });
    const loaded = await loadBleHistory(legacyStorage());
    expect(loaded.store).toEqual({ header: null, rows: [] });
  });
});

describe('migration : cas limites de la source héritée', () => {
  it('source vide (ancien effacement) : clé supprimée, aucune erreur', async () => {
    installFakeIndexedDb();
    const legacy = legacyStorage({ header: null, rows: [] });
    const result = await loadBleHistory(legacy);
    expect(result.storageError).toBeNull();
    expect(result.store).toEqual({ header: null, rows: [] });
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(false);
  });

  it('en-tête seul sans lignes : migré et vérifié avant suppression', async () => {
    installFakeIndexedDb();
    const legacy = legacyStorage({ header: HEADER, rows: [] });
    const result = await loadBleHistory(legacy);
    expect(result.storageError).toBeNull();
    expect(result.store.header).toBe(HEADER);
    expect(legacy.data.has(LEGACY_HISTORY_KEY)).toBe(false);
    expect((await loadBleHistory(legacyStorage())).store.header).toBe(HEADER);
  });
});


describe('stockage persistant (audit Claude)', () => {
  it('déjà persistant, accordé, refusé, absent et erreur sont distingués', async () => {
    await expect(requestPersistentStorage({
      persisted: async () => true, persist: async () => false,
    })).resolves.toBe('persistent');
    await expect(requestPersistentStorage({
      persisted: async () => false, persist: async () => true,
    })).resolves.toBe('granted');
    await expect(requestPersistentStorage({
      persist: async () => false,
    })).resolves.toBe('denied');
    await expect(requestPersistentStorage(null)).resolves.toBe('unsupported');
    await expect(requestPersistentStorage({
      persist: async () => { throw new Error('refus'); },
    })).resolves.toBe('error');
  });
});


describe('backupExportGate', () => {
  it('bloque pendant le chargement, même si ok vaut encore vrai', () => {
    expect(backupExportGate(false, true)).toBe('chargement');
    expect(backupExportGate(false, false)).toBe('chargement');
  });
  it('bloque si l’inventaire chargé est illisible', () => {
    expect(backupExportGate(true, false)).toBe('illisible');
  });
  it('autorise seulement chargé et lisible', () => {
    expect(backupExportGate(true, true)).toBe('pret');
  });
});


describe('journal d’horloge : aucune perte silencieuse, réparation conservant l’original', () => {
  const entry = (receivedAt: number) => ({
    receivedAt, rawDate: '27/12/2026 10:00:00', rawTimestamp: receivedAt,
    durationDays: 100, timeOfDayAdvanceMinutes: 94,
  });

  it('ajout après lecture échouée : ok=false, ancienne entrée intacte', async () => {
    const fake = installFakeIndexedDb();
    expect(await appendClockJournalEntry(entry(1_000)))
      .toEqual({ ok: true, entries: [entry(1_000)] });
    fake.options.failStores = new Set(['kv']);
    const failed = await appendClockJournalEntry(entry(2_000));
    expect(failed.ok).toBe(false);
    expect(failed.entries).toEqual([entry(2_000)]);
    fake.options.failStores?.clear();
    expect(await loadClockJournal()).toEqual([entry(1_000)]);
  });

  it('fusion après lecture échouée : ok=false, journal local intact', async () => {
    const fake = installFakeIndexedDb();
    await appendClockJournalEntry(entry(1_000));
    fake.options.failStores = new Set(['kv']);
    const failed = await mergeClockJournal([entry(2_000)]);
    expect(failed.ok).toBe(false);
    fake.options.failStores?.clear();
    expect(await loadClockJournal()).toEqual([entry(1_000)]);
    const merged = await mergeClockJournal([entry(2_000)]);
    expect(merged).toEqual({ ok: true, entries: [entry(1_000), entry(2_000)] });
  });

  it('écriture échouée : ok=false dit, pas une série montrée sauvée', async () => {
    const fake = installFakeIndexedDb();
    await appendClockJournalEntry(entry(1_000));
    fake.options.failPutStores = new Set(['kv']);
    const failed = await appendClockJournalEntry(entry(2_000));
    expect(failed).toEqual({ ok: false, entries: [entry(1_000), entry(2_000)] });
    fake.options.failPutStores?.clear();
    expect(await loadClockJournal()).toEqual([entry(1_000)]);
  });

  it('entrée invalide dans le tableau : réparation, original conservé, valides gardées', async () => {
    const fake = installFakeIndexedDb();
    await appendClockJournalEntry(entry(1_000));
    const stored = [entry(1_000), { corrompu: true }];
    fake.db.stores.get('kv')?.set('clock-journal-v1', stored);
    const repaired = await appendClockJournalEntry(entry(2_000));
    expect(repaired).toEqual({
      ok: true, entries: [entry(1_000), entry(2_000)],
      repaired: true, discarded: 1,
    });
    // Journal actif réparé, original invalide intact sous sa clé.
    expect(await loadClockJournal()).toEqual([entry(1_000), entry(2_000)]);
    expect(fake.db.stores.get('kv')?.get(CLOCK_JOURNAL_INVALID_ORIGINAL_KEY))
      .toEqual(stored);
    expect((await loadClockJournalStrict()).invalidOriginalKept).toBe(true);
    // Le journal réparé accepte de nouveau les fusions.
    const merged = await mergeClockJournal([entry(3_000)]);
    expect(merged.ok).toBe(true);
    expect(await loadClockJournal())
      .toEqual([entry(1_000), entry(2_000), entry(3_000)]);
  });

  it('valeur stockée corrompue (pas un tableau) : réparation, original conservé', async () => {
    const fake = installFakeIndexedDb();
    await appendClockJournalEntry(entry(1_000));
    fake.db.stores.get('kv')?.set('clock-journal-v1', 'corrompu');
    const repaired = await appendClockJournalEntry(entry(2_000));
    expect(repaired).toEqual({
      ok: true, entries: [entry(2_000)], repaired: true, discarded: 1,
    });
    expect(fake.db.stores.get('kv')?.get(CLOCK_JOURNAL_INVALID_ORIGINAL_KEY))
      .toBe('corrompu');
    expect(await loadClockJournal()).toEqual([entry(2_000)]);
  });

  it('réparation au démarrage : valides réécrites, original conservé', async () => {
    const fake = installFakeIndexedDb();
    const stored = [entry(1_000), { ...entry(2_000), timeOfDayAdvanceMinutes: -720 }];
    fake.db.stores.set('kv', new Map([['clock-journal-v1', stored]]));
    expect(await repairClockJournal()).toEqual({
      ok: true, entries: [entry(1_000)], repaired: true, discarded: 1,
    });
    expect(fake.db.stores.get('kv')?.get(CLOCK_JOURNAL_INVALID_ORIGINAL_KEY))
      .toEqual(stored);
    expect(await loadClockJournal()).toEqual([entry(1_000)]);
  });

  it('seconde réparation différente : premier original jamais écrasé', async () => {
    const fake = installFakeIndexedDb();
    fake.db.stores.set('kv', new Map([['clock-journal-v1', 'premier']]));
    await repairClockJournal();
    fake.db.stores.get('kv')?.set('clock-journal-v1', 'second');
    await repairClockJournal();
    expect(fake.db.stores.get('kv')?.get(CLOCK_JOURNAL_INVALID_ORIGINAL_KEY))
      .toBe('premier');
    expect(fake.db.stores.get('kv')
      ?.get(`${CLOCK_JOURNAL_INVALID_ORIGINAL_KEY}-2`)).toBe('second');
  });

  it('écriture échouée pendant la réparation : original actif intact, pas de copie', async () => {
    const fake = installFakeIndexedDb();
    const stored = [entry(1_000), { corrompu: true }];
    fake.db.stores.set('kv', new Map([['clock-journal-v1', stored]]));
    fake.options.failPutStores = new Set(['kv']);
    const failed = await appendClockJournalEntry(entry(2_000));
    expect(failed.ok).toBe(false);
    fake.options.failPutStores?.clear();
    expect(fake.db.stores.get('kv')?.get('clock-journal-v1')).toEqual(stored);
    expect(fake.db.stores.get('kv')?.has(CLOCK_JOURNAL_INVALID_ORIGINAL_KEY))
      .toBe(false);
  });

  it('validation avant écriture : entrée invalide refusée, base inchangée', async () => {
    const fake = installFakeIndexedDb();
    await appendClockJournalEntry(entry(1_000));
    for (const bad of [
      { ...entry(2_000), timeOfDayAdvanceMinutes: -720 },
      { ...entry(2_000), durationDays: -1 },
    ]) {
      expect(await appendClockJournalEntry(bad))
        .toEqual({ ok: false, entries: [], discarded: 1 });
    }
    expect(await loadClockJournal()).toEqual([entry(1_000)]);
    expect(fake.db.stores.get('kv')?.has(CLOCK_JOURNAL_INVALID_ORIGINAL_KEY))
      .toBe(false);
  });

  it('fusion : entrées fournies invalides écartées et comptées, valides écrites', async () => {
    installFakeIndexedDb();
    await appendClockJournalEntry(entry(1_000));
    const merged = await mergeClockJournal([
      entry(2_000),
      { ...entry(3_000), durationDays: -5 },
    ]);
    expect(merged).toEqual({
      ok: true, entries: [entry(1_000), entry(2_000)], discarded: 1,
    });
    expect(await loadClockJournal()).toEqual([entry(1_000), entry(2_000)]);
  });
});

describe('journal décisions : copie brute avant écrasement', () => {
  it('entrées invalides conservées telles quelles, valides fusionnées', async () => {
    const fake = installFakeIndexedDb();
    await saveImportedRecords([]);
    const raw = { executions: [{ schema: 99, note: 'futur' }], lines: [null] };
    fake.db.stores.get('kv')?.set('decision-logs-v1', raw);
    const result = await appendDecisionJournal({ executions: [], lines: [] });
    expect(result.ok).toBe(true);
    expect(result.discarded).toBe(2);
    expect(fake.db.stores.get('kv')?.get(DECISION_JOURNAL_INVALID_ORIGINAL_KEY)).toEqual(raw);
    expect((await loadDecisionJournal()).journal).toEqual({ executions: [], lines: [] });
  });
  it('voisin sain : journal valide, aucune copie brute créée', async () => {
    const fake = installFakeIndexedDb();
    await saveImportedRecords([]);
    fake.db.stores.get('kv')?.set('decision-logs-v1', { executions: [], lines: [] });
    expect((await appendDecisionJournal({ executions: [], lines: [] })).ok).toBe(true);
    expect(fake.db.stores.get('kv')?.has(DECISION_JOURNAL_INVALID_ORIGINAL_KEY)).toBe(false);
  });
});
