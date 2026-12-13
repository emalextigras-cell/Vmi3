/**
 * Stockage IndexedDB : relevés importés et archives sources originales.
 * L'historique BLE reste géré par la session (localStorage) ; les imports
 * et archives, potentiellement volumineux, vivent ici.
 */
import { isValidRecord, type VmiRecord } from './records';

const DB_NAME = 'vmi3';
const DB_VERSION = 1;

export interface SourceArchive {
  sha256: string;
  fileName: string;
  importedAt: number;
  size: number;
  /** Contenu original en base64, récupérable tel quel. */
  base64: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('archives')) {
        db.createObjectStore('archives', { keyPath: 'sha256' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB indisponible'));
  });
}

async function tx<T>(
  store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = run(db.transaction(store, mode).objectStore(store));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Erreur IndexedDB'));
    });
  } finally {
    db.close();
  }
}

const IMPORTED_KEY = 'imported-records-v1';

export async function loadImportedRecords(): Promise<VmiRecord[]> {
  try {
    const value = await tx<unknown>('kv', 'readonly', (s) => s.get(IMPORTED_KEY));
    return Array.isArray(value) ? value.filter(isValidRecord) : [];
  } catch { return []; }
}

export async function saveImportedRecords(records: VmiRecord[]): Promise<boolean> {
  try {
    await tx('kv', 'readwrite', (s) => s.put(records, IMPORTED_KEY));
    return true;
  } catch { return false; }
}

export async function saveArchive(archive: SourceArchive): Promise<boolean> {
  try {
    await tx('archives', 'readwrite', (s) => s.put(archive));
    return true;
  } catch { return false; }
}

export async function listArchives(): Promise<Omit<SourceArchive, 'base64'>[]> {
  try {
    const db = await openDb();
    try {
      const metas = await new Promise<Omit<SourceArchive, 'base64'>[]>((resolve, reject) => {
        const out: Omit<SourceArchive, 'base64'>[] = [];
        const request = db.transaction('archives', 'readonly').objectStore('archives').openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(out); return; }
          const { base64: _base64, ...rest } = cursor.value as SourceArchive;
          out.push(rest);
          cursor.continue();
        };
        request.onerror = () => reject(request.error ?? new Error('Erreur IndexedDB'));
      });
      return metas.sort((a, b) => b.importedAt - a.importedAt);
    } finally { db.close(); }
  } catch { return []; }
}

export async function getArchive(sha256: string): Promise<SourceArchive | null> {
  try {
    return await tx<SourceArchive | undefined>('archives', 'readonly', (s) => s.get(sha256)) ?? null;
  } catch { return null; }
}

export function bufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 32_768;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
