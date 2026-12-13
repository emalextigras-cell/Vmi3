import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VmiRecord } from './records';
import {
  base64ToBuffer, bufferToBase64, getArchive, listArchives,
  loadImportedRecords, saveArchive, saveImportedRecords, type SourceArchive,
} from './storage';

/**
 * Tests du stockage (audit 2026-12-13, §5) sans IndexedDB réel (absent
 * en Node) : un faux IndexedDB minimal en mémoire, suffisant pour le
 * contrat utilisé par storage.ts (open/upgrade, get/put, curseur).
 * Il permet de tester la validation des relevés restaurés et les
 * replis en cas d'erreur, que l'UI consomme via booléens/valeurs vides.
 */

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;

  succeed(result: T): this {
    this.result = result;
    queueMicrotask(() => this.onsuccess?.());
    return this;
  }

  fail(error: Error): this {
    this.error = error;
    queueMicrotask(() => this.onerror?.());
    return this;
  }
}

interface FakeCursor {
  value: unknown;
  continue: () => void;
}

class FakeStore {
  constructor(
    private readonly db: FakeDb,
    private readonly name: string,
    private readonly failRequests: boolean,
  ) {}

  private data(): Map<unknown, unknown> {
    let store = this.db.stores.get(this.name);
    if (!store) {
      store = new Map();
      this.db.stores.set(this.name, store);
    }
    return store;
  }

  get(key: unknown): FakeRequest<unknown> {
    const request = new FakeRequest<unknown>();
    if (this.failRequests) return request.fail(new Error('lecture refusée'));
    return request.succeed(this.data().get(key));
  }

  put(value: unknown, key?: unknown): FakeRequest<unknown> {
    const request = new FakeRequest<unknown>();
    if (this.failRequests) return request.fail(new Error('écriture refusée'));
    const keyPath = this.db.keyPaths.get(this.name);
    const effectiveKey = key
      ?? (keyPath ? (value as Record<string, unknown>)[keyPath] : undefined);
    this.data().set(effectiveKey, value);
    return request.succeed(effectiveKey);
  }

  openCursor(): FakeRequest<FakeCursor | null> {
    const request = new FakeRequest<FakeCursor | null>();
    if (this.failRequests) return request.fail(new Error('curseur refusé'));
    const values = [...this.data().values()];
    let index = 0;
    const cursorAt = (i: number): FakeCursor | null => (i < values.length
      ? {
          value: values[i],
          continue: () => {
            index++;
            request.result = cursorAt(index);
            queueMicrotask(() => request.onsuccess?.());
          },
        }
      : null);
    return request.succeed(cursorAt(0));
  }
}

class FakeDb {
  readonly stores = new Map<string, Map<unknown, unknown>>();
  readonly keyPaths = new Map<string, string>();
  closed = false;

  constructor(private readonly failRequests: boolean) {}

  readonly objectStoreNames = {
    contains: (name: string): boolean => this.stores.has(name),
  };

  createObjectStore(name: string, options?: { keyPath?: string }): Record<string, never> {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    if (options?.keyPath) this.keyPaths.set(name, options.keyPath);
    return {};
  }

  transaction(_store: string): { objectStore: (name: string) => FakeStore } {
    return { objectStore: (name: string) => new FakeStore(this, name, this.failRequests) };
  }

  close(): void {
    this.closed = true;
  }
}

interface FakeIndexedDb {
  db: FakeDb;
  open: (name: string, version: number) => FakeRequest<FakeDb>;
}

function installFakeIndexedDb(
  options: { failOpen?: boolean; failRequests?: boolean } = {},
): FakeIndexedDb {
  const db = new FakeDb(options.failRequests ?? false);
  const fake: FakeIndexedDb = {
    db,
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
    volume: 337, durationDays: 100, filterIndexPct: 10, motorPressure: 50,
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
    expect(await loadImportedRecords()).toEqual([]);
    const records = [record(1_000), record(2_000, { salonTemp: null })];
    expect(await saveImportedRecords(records)).toBe(true);
    expect(await loadImportedRecords()).toEqual(records);
    expect(await saveImportedRecords([])).toBe(true);
    expect(await loadImportedRecords()).toEqual([]);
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
    expect(await loadImportedRecords()).toEqual([valid, valid2]);
  });

  it('valeur stockée non-tableau : liste vide, pas de crash', async () => {
    const fake = installFakeIndexedDb();
    await saveImportedRecords([]);
    fake.db.stores.get('kv')?.set('imported-records-v1', { corrompu: true });
    expect(await loadImportedRecords()).toEqual([]);
    fake.db.stores.get('kv')?.set('imported-records-v1', 'texte');
    expect(await loadImportedRecords()).toEqual([]);
  });
});

describe('archives sources (IndexedDB simulé)', () => {
  it('save/list/get : métadonnées sans base64, triées récentes d’abord', async () => {
    installFakeIndexedDb();
    expect(await listArchives()).toEqual([]);
    expect(await saveArchive(archive('aaa', 1_000))).toBe(true);
    expect(await saveArchive(archive('bbb', 3_000))).toBe(true);
    expect(await saveArchive(archive('ccc', 2_000))).toBe(true);

    const metas = await listArchives();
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
    const metas = await listArchives();
    expect(metas).toHaveLength(1);
    expect(metas[0]?.fileName).toBe('nouveau.csv');
    expect(metas[0]?.importedAt).toBe(5_000);
  });
});

describe('replis en cas d’échec IndexedDB', () => {
  it('ouverture refusée : valeurs vides et booléens false, jamais d’exception', async () => {
    installFakeIndexedDb({ failOpen: true });
    expect(await loadImportedRecords()).toEqual([]);
    expect(await saveImportedRecords([record(1_000)])).toBe(false);
    expect(await saveArchive(archive('aaa', 1_000))).toBe(false);
    expect(await listArchives()).toEqual([]);
    expect(await getArchive('aaa')).toBeNull();
  });

  it('requêtes refusées : mêmes replis', async () => {
    installFakeIndexedDb({ failRequests: true });
    expect(await loadImportedRecords()).toEqual([]);
    expect(await saveImportedRecords([record(1_000)])).toBe(false);
    expect(await saveArchive(archive('aaa', 1_000))).toBe(false);
    expect(await listArchives()).toEqual([]);
    expect(await getArchive('aaa')).toBeNull();
  });

  it('IndexedDB absent (Node, navigateur sans support) : mêmes replis', async () => {
    vi.stubGlobal('indexedDB', undefined);
    expect(await loadImportedRecords()).toEqual([]);
    expect(await saveImportedRecords([record(1_000)])).toBe(false);
    expect(await saveArchive(archive('aaa', 1_000))).toBe(false);
    expect(await listArchives()).toEqual([]);
    expect(await getArchive('aaa')).toBeNull();
  });
});
