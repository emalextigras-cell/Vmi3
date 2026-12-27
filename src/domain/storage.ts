/**
 * Stockage IndexedDB : historique BLE, relevés importés et archives
 * sources originales.
 *
 * Historique BLE (audit externe, point 4) : il vivait en localStorage
 * (clé `vmi3-history-v1`, ~461 octets/relevé, quota ~5 Mio, jamais
 * purgé) ; il vit désormais dans le store `history` (une ligne par
 * relevé, clé de déduplication en keyPath), l'en-tête CSV dans `kv`.
 * La migration depuis localStorage est sans perte : fusion dédupliquée
 * en transaction atomique, relecture de vérification, et suppression de
 * l'ancienne clé seulement après vérification complète. Tout échec
 * conserve la source intacte, est signalé à l'UI et réessayé au
 * lancement suivant. Voir loadBleHistory.
 *
 * Version 2 de la base : l'upgrade ajoute le store `history` sans
 * toucher `kv`/`archives` (imports et archives préservés). Attention
 * retour arrière : une ancienne version de l'app (base v1) ne sait pas
 * ouvrir une base v2 — imports/archives/historique y paraîtront vides
 * (sans être détruits) jusqu'à réinstallation de la nouvelle version.
 */
import {
  defaultLegacyStorage, historyRetentionLevel, mergeHistoryRows,
  normalizeHistoryRow, readLegacyHistory, removeLegacyHistory,
  HISTORY_MAX_ROWS,
  type HistoryRetentionLevel, type HistoryRow, type HistoryStore,
  type StorageLike,
} from './history';
import { dedupeRecords, isValidRecord, type VmiRecord } from './records';
import {
  appendClockJournal, isClockJournalEntry, CLOCK_JOURNAL_MAX,
  type ClockJournalEntry,
} from './clock-journal';
import {
  mergeDecisionJournal, parseDecisionJournal, type DecisionJournal,
} from './decision-journal';

const DB_NAME = 'vmi3';
const DB_VERSION = 2;
const HISTORY_STORE = 'history';
const HISTORY_META_KEY = 'history-meta-v1';
const IMPORTED_KEY = 'imported-records-v1';
const CLOCK_JOURNAL_KEY = 'clock-journal-v1';
const DECISION_LOGS_KEY = 'decision-logs-v1';
const LAST_BACKUP_EXPORT_KEY = 'vmi3-last-backup-export-at';
/** Ouverture bornée : une base bloquée (autre onglet) ne doit pas pendre l'UI. */
const OPEN_TIMEOUT_MS = 15_000;

export interface SourceArchive {
  sha256: string;
  fileName: string;
  importedAt: number;
  size: number;
  /** Contenu original en base64, récupérable tel quel. */
  base64: string;
}

interface HistoryMeta {
  header: string | null;
  updatedAt: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('IndexedDB bloquée (autre onglet ?) : ouverture abandonnée après 15 s'));
    }, OPEN_TIMEOUT_MS);
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error('IndexedDB indisponible'));
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('archives')) {
        db.createObjectStore('archives', { keyPath: 'sha256' });
      }
      if (!db.objectStoreNames.contains(HISTORY_STORE)) {
        db.createObjectStore(HISTORY_STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) { db.close(); return; }
      settled = true;
      clearTimeout(timer);
      // Ne jamais bloquer un futur upgrade depuis un autre onglet.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(request.error ?? new Error('IndexedDB indisponible'));
    };
  });
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Erreur IndexedDB'));
  });
}

/**
 * Transaction IndexedDB complète : on attend le commit (oncomplete),
 * pas seulement le succès des requêtes — une écriture n'est durable
 * qu'au commit. Le callback peut enchaîner des requêtes en awaitant
 * leurs promesses (motif standard, cf. bibliothèque `idb`) : la
 * transaction reste active tant que des requêtes sont en cours, et
 * tout échec l'annule en bloc (aucune écriture partielle).
 */
async function transact<T>(
  stores: string[],
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = await openDb();
  try {
    const tx = db.transaction(stores, mode);
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Transaction IndexedDB annulée'));
      tx.onerror = () => reject(tx.error ?? new Error('Erreur IndexedDB'));
    });
    // Évite un rejet non géré si `run` échoue avant l'attente du commit.
    committed.catch(() => undefined);
    let result: T;
    try {
      result = await run(tx);
    } catch (error) {
      // Annuler explicitement : sans abort, des requêtes déjà émises
      // pourraient committer malgré l'échec du callback.
      try { tx.abort(); } catch { /* déjà annulée par l'erreur de requête */ }
      await committed.catch(() => undefined);
      throw error;
    }
    await committed;
    return result;
  } finally {
    db.close();
  }
}


// --- Stockage persistant navigateur/WebView ---

export type PersistentStorageStatus =
  | 'persistent' | 'granted' | 'denied' | 'unsupported' | 'error';

export interface PersistentStorageManager {
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
}

/**
 * Demande au navigateur/WebView de ne pas évincer les données locales
 * sous pression de stockage. Best effort seulement : un refus ou une
 * API absente ne bloque rien et ne remplace jamais une sauvegarde
 * exportée hors du téléphone.
 */
export async function requestPersistentStorage(
  manager: PersistentStorageManager | null | undefined = (
    typeof navigator !== 'undefined' ? navigator.storage : undefined),
): Promise<PersistentStorageStatus> {
  if (!manager || typeof manager.persist !== 'function') return 'unsupported';
  try {
    if (typeof manager.persisted === 'function' && await manager.persisted()) {
      return 'persistent';
    }
    return await manager.persist() ? 'granted' : 'denied';
  } catch {
    return 'error';
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- Historique BLE ---

export interface HistoryLoadResult {
  /** Historique utilisable (IndexedDB ∪ ancien localStorage si présent). */
  store: HistoryStore;
  /** Échec de stockage à afficher ; null si tout est en ordre. */
  storageError: string | null;
  /** Lignes héritées migrées et vérifiées pendant ce chargement. */
  migratedRows: number;
  /** L'ancienne clé localStorage subsiste (migration incomplète). */
  legacyKept: boolean;
}

export interface HistorySaveResult {
  ok: boolean;
  /** Total de lignes dans IndexedDB après écriture (null si échec). */
  total: number | null;
  retention: HistoryRetentionLevel;
  storageError: string | null;
}

/**
 * Charge l'historique BLE et migre l'ancien format si nécessaire.
 *
 * Séquence sans perte, idempotente :
 * 1. relire IndexedDB et l'ancien localStorage (jamais modifié ici) ;
 * 2. si l'ancien format contient des lignes (ou un en-tête) absents
 *    d'IndexedDB — premier lancement, ou crash entre commit et
 *    suppression de la clé, ou copie de secours — les fusionner par
 *    upsert dédupliqué en une transaction atomique ;
 * 3. relire IndexedDB et vérifier que chaque clé source y est présente
 *    (compte migré == compte source unique, en-tête compris) ;
 * 4. seulement alors, supprimer l'ancienne clé.
 * Échec à une étape, entrées héritées inexploitables ou JSON corrompu :
 * la source reste intacte, l'erreur est retournée pour affichage, et le
 * prochain lancement réessaie. Les lignes valides restent utilisables
 * en mémoire dans tous les cas (union des deux sources).
 */
export async function loadBleHistory(
  legacyStorage: StorageLike | null | undefined = undefined,
): Promise<HistoryLoadResult> {
  const legacy = readLegacyHistory(
    legacyStorage === undefined ? defaultLegacyStorage() : legacyStorage);
  let idbStore: HistoryStore;
  try {
    idbStore = await readHistoryFromIdb();
  } catch (error) {
    // IndexedDB illisible : ne rien écraser, servir l'ancien format en
    // mémoire et le dire. La migration réessaiera au prochain lancement.
    return {
      store: legacy.store,
      storageError: `Historique IndexedDB illisible (${errorText(error)}) : `
        + (legacy.present
          ? 'ancien stockage local utilisé en attendant, rien n’a été supprimé.'
          : 'aucun historique local récupérable pour le moment, rien n’a été supprimé.'),
      migratedRows: 0,
      legacyKept: legacy.present,
    };
  }

  if (!legacy.present) {
    return { store: idbStore, storageError: null, migratedRows: 0, legacyKept: false };
  }
  if (legacy.corrupt) {
    return {
      store: idbStore,
      storageError: 'Ancien historique local illisible (données corrompues) : '
        + 'conservé tel quel pour récupération manuelle, migration impossible. '
        + 'Exporte une sauvegarde, puis efface l’historique local si tu acceptes de le perdre.',
      migratedRows: 0,
      legacyKept: true,
    };
  }

  const sourceRows = legacy.store.rows;
  const headerToMigrate = idbStore.header === null ? legacy.store.header : null;
  let migratedRows = 0;
  try {
    if (sourceRows.length > 0 || headerToMigrate !== null) {
      const saved = await saveBleHistoryRows(sourceRows, headerToMigrate);
      if (!saved.ok) throw new Error(saved.storageError ?? 'écriture refusée');
      migratedRows = sourceRows.length;
    }
    // Vérification par relecture : chaque clé source doit être présente.
    const verified = await readHistoryFromIdb();
    const verifiedKeys = new Set(verified.rows.map((r) => r.key));
    const missing = sourceRows.filter((r) => !verifiedKeys.has(r.key));
    if (missing.length > 0) {
      throw new Error(`vérification incomplète : ${missing.length} ligne(s) absente(s) après écriture`);
    }
    if (legacy.store.header !== null && verified.header === null) {
      throw new Error('vérification incomplète : en-tête absent après écriture');
    }
    if (legacy.invalidEntries > 0) {
      // Lignes valides migrées, mais des entrées inexploitables subsistent
      // dans la source : la conserver intacte plutôt que les perdre.
      return {
        store: verified,
        storageError: `Migration partielle : ${sourceRows.length} ligne(s) migrée(s), `
          + `mais ${legacy.invalidEntries} entrée(s) de l’ancien stockage sont inexploitables. `
          + 'Ancien stockage conservé intact ; exporte une sauvegarde avant tout effacement.',
        migratedRows,
        legacyKept: true,
      };
    }
    const removed = removeLegacyHistory(
      legacyStorage === undefined ? defaultLegacyStorage() : legacyStorage);
    if (!removed) {
      return {
        store: verified,
        storageError: 'Historique migré et vérifié dans IndexedDB, mais l’ancien '
          + 'stockage local n’a pas pu être supprimé : la migration se refera '
          + 'sans doublon au prochain lancement.',
        migratedRows,
        legacyKept: true,
      };
    }
    return { store: verified, storageError: null, migratedRows, legacyKept: false };
  } catch (error) {
    // Échec partiel : source intacte, union utilisable en mémoire, réessai
    // au prochain lancement (la fusion dédupliquée ne duplique rien).
    const union: HistoryStore = {
      header: idbStore.header ?? legacy.store.header,
      rows: [...idbStore.rows],
    };
    mergeHistoryRows(union, sourceRows);
    return {
      store: union,
      storageError: `Migration de l’historique vers IndexedDB échouée (${errorText(error)}) : `
        + 'ancien stockage conservé intact, nouvel essai au prochain lancement. '
        + 'Tes lignes restent affichées ; exporte une sauvegarde par prudence.',
      migratedRows: 0,
      legacyKept: true,
    };
  }
}

async function readHistoryFromIdb(): Promise<HistoryStore> {
  return transact([HISTORY_STORE, 'kv'], 'readonly', async (tx) => {
    const [rawRows, rawMeta] = await Promise.all([
      requestToPromise(tx.objectStore(HISTORY_STORE).getAll()),
      requestToPromise(tx.objectStore('kv').get(HISTORY_META_KEY)),
    ]);
    const store: HistoryStore = {
      header: rawMeta && typeof rawMeta === 'object'
        && typeof (rawMeta as HistoryMeta).header === 'string'
        ? (rawMeta as HistoryMeta).header
        : null,
      rows: [],
    };
    const rows = (Array.isArray(rawRows) ? rawRows : [])
      .map(normalizeHistoryRow)
      .filter((r): r is HistoryRow => r !== null);
    mergeHistoryRows(store, rows);
    return store;
  });
}

/**
 * Enregistre des lignes (fin de transfert, restauration, migration) par
 * upsert dédupliqué en une transaction atomique : une ligne complète
 * remplace sa version partielle, jamais l'inverse ; les lignes déjà en
 * base et absentes de `rows` sont conservées (aucune suppression ici).
 * Le plafond de rétention est souple : au-delà, on enregistre quand
 * même et on signale le niveau — jamais de purge silencieuse.
 */
export async function saveBleHistoryRows(
  rows: HistoryRow[],
  header: string | null,
  options: { maxRows?: number } = {},
): Promise<HistorySaveResult> {
  const maxRows = options.maxRows ?? HISTORY_MAX_ROWS;
  try {
    const total = await transact([HISTORY_STORE, 'kv'], 'readwrite', async (tx) => {
      const store = tx.objectStore(HISTORY_STORE);
      const existingCount = await requestToPromise(store.count());
      // Dédupliquer l'entrée elle-même (complète préférée à partielle).
      const incoming: HistoryStore = { header: null, rows: [] };
      mergeHistoryRows(incoming, rows);
      const existing = await Promise.all(incoming.rows.map(async (row) => ({
        row,
        current: normalizeHistoryRow(await requestToPromise(store.get(row.key))),
      })));
      let added = 0;
      for (const { row, current } of existing) {
        if (!current) { store.put(row); added++; }
        else if (current.partial && !row.partial) store.put(row);
        else if (current.partial && row.partial
          && Boolean(current.abandoned) !== Boolean(row.abandoned)) store.put(row);
      }
      if (header !== null) {
        const meta: HistoryMeta = { header, updatedAt: Date.now() };
        tx.objectStore('kv').put(meta, HISTORY_META_KEY);
      }
      return existingCount + added;
    });
    return {
      ok: true,
      total,
      retention: historyRetentionLevel(total, maxRows),
      storageError: null,
    };
  } catch (error) {
    return {
      ok: false,
      total: null,
      retention: 'ok',
      storageError: `Enregistrement de l’historique dans IndexedDB échoué (${errorText(error)}).`,
    };
  }
}

/**
 * Efface l'historique BLE d'IndexedDB (lignes + en-tête) en une
 * transaction. L'appelant supprime ensuite l'ancienne clé localStorage
 * et ne vide l'affichage qu'en cas de succès : un échec laisse les
 * lignes visibles et signalées, jamais un effacement fantôme.
 */
export async function clearBleHistory(): Promise<{ ok: boolean; storageError: string | null }> {
  try {
    await transact([HISTORY_STORE, 'kv'], 'readwrite', async (tx) => {
      tx.objectStore(HISTORY_STORE).clear();
      const meta: HistoryMeta = { header: null, updatedAt: Date.now() };
      tx.objectStore('kv').put(meta, HISTORY_META_KEY);
    });
    return { ok: true, storageError: null };
  } catch (error) {
    return {
      ok: false,
      storageError: `Effacement de l’historique dans IndexedDB échoué (${errorText(error)}) : lignes conservées.`,
    };
  }
}

// --- Relevés importés et archives sources ---

export interface ImportedRecordsLoad {
  records: VmiRecord[];
  /** false = lecture impossible ou entrées invalides : ne pas écraser. */
  ok: boolean;
  invalidCount: number;
}

export async function loadImportedRecords(): Promise<ImportedRecordsLoad> {
  try {
    const value = await transact(['kv'], 'readonly', (tx) => (
      requestToPromise(tx.objectStore('kv').get(IMPORTED_KEY))));
    if (value === undefined) return { records: [], ok: true, invalidCount: 0 };
    if (!Array.isArray(value)) return { records: [], ok: false, invalidCount: 1 };
    const valid = value.filter(isValidRecord);
    const invalidCount = value.length - valid.length;
    return {
      records: dedupeRecords(valid).records,
      ok: invalidCount === 0,
      invalidCount,
    };
  } catch { return { records: [], ok: false, invalidCount: 0 }; }
}

export async function saveImportedRecords(records: VmiRecord[]): Promise<boolean> {
  try {
    // Point de passage unique import + restauration : dédupliquer ici
    // empêche le stockage de grossir à chaque réimport du même fichier
    // ou restauration de la même sauvegarde (doublons exacts seulement,
    // voir dedupeRecords).
    const deduped = dedupeRecords(records).records;
    await transact(['kv'], 'readwrite', async (tx) => {
      tx.objectStore('kv').put(deduped, IMPORTED_KEY);
    });
    return true;
  } catch { return false; }
}

export async function saveArchive(archive: SourceArchive): Promise<boolean> {
  try {
    await transact(['archives'], 'readwrite', async (tx) => {
      tx.objectStore('archives').put(archive);
    });
    return true;
  } catch { return false; }
}

export type ArchiveSaveResult = 'saved' | 'already-present' | 'conflict' | 'failed';

/**
 * Restauration d'archive sans écrasement : même SHA et même contenu =
 * déjà présente ; même SHA mais contenu différent = conflit refusé,
 * l'archive locale saine est conservée.
 */
export async function saveArchiveChecked(
  archive: SourceArchive,
): Promise<ArchiveSaveResult> {
  try {
    return await transact(['archives'], 'readwrite', (tx) => new Promise((resolve, reject) => {
      const store = tx.objectStore('archives');
      const request = store.get(archive.sha256);
      request.onsuccess = () => {
        const existing = request.result as SourceArchive | undefined;
        if (existing) {
          resolve(existing.base64 === archive.base64 && existing.size === archive.size
            ? 'already-present' : 'conflict');
          return;
        }
        const put = store.put(archive);
        put.onsuccess = () => resolve('saved');
        put.onerror = () => reject(put.error ?? new Error('Erreur IndexedDB'));
      };
      request.onerror = () => reject(request.error ?? new Error('Erreur IndexedDB'));
    }));
  } catch { return 'failed'; }
}

export interface ArchivesInventory { ok: boolean; archives: Omit<SourceArchive, 'base64'>[] }

/**
 * Porte d'export de sauvegarde complète, trois états :
 * chargement (inventaire pas encore lu), illisible (lecture échouée),
 * prêt. Seul « prêt » autorise l'export : les deux autres bloquent,
 * pour ne jamais omettre les archives en silence.
 */
export type BackupExportGate = 'chargement' | 'illisible' | 'pret';

export function backupExportGate(loaded: boolean, ok: boolean): BackupExportGate {
  if (!loaded) return 'chargement';
  return ok ? 'pret' : 'illisible';
}

export async function listArchives(): Promise<ArchivesInventory> {
  try {
    // Curseur plutôt que getAll : ne pas charger tous les contenus
    // base64 en mémoire pour ne garder que les métadonnées.
    const archives = await transact(['archives'], 'readonly', (tx) => new Promise<Omit<SourceArchive, 'base64'>[]>((resolve, reject) => {
      const metas: Omit<SourceArchive, 'base64'>[] = [];
      const request = tx.objectStore('archives').openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve(metas.sort((a, b) => b.importedAt - a.importedAt));
          return;
        }
        const { base64: _base64, ...rest } = cursor.value as SourceArchive;
        metas.push(rest);
        cursor.continue();
      };
      request.onerror = () => reject(request.error ?? new Error('Erreur IndexedDB'));
    }));
    return { ok: true, archives };
  } catch { return { ok: false, archives: [] }; }
}

export async function getArchive(sha256: string): Promise<SourceArchive | null> {
  try {
    const value = await transact(['archives'], 'readonly', (tx) => (
      requestToPromise(tx.objectStore('archives').get(sha256))));
    return (value as SourceArchive | undefined) ?? null;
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

// --- Journal du décalage d'horloge historique ---

/**
 * Lecture stricte du journal d'horloge : ok=false si la lecture échoue,
 * si la valeur stockée n'est pas un tableau, ou si une entrée du tableau
 * est invalide. Une clé absente est un journal vide légitime (premier
 * lancement). Sans cette distinction, une lecture échouée devenait une
 * liste vide, puis l'écriture suivante remplaçait le journal existant
 * par cette liste incomplète (perte silencieuse, constat Copilot du
 * 27/12/2026 vérifié dans le code). Les entrées valides sont rendues
 * même si ok=false, pour l'affichage seulement.
 */
function parseClockJournal(value: unknown): {
  ok: boolean; entries: ClockJournalEntry[];
} {
  if (value === undefined) return { ok: true, entries: [] };
  if (!Array.isArray(value)) return { ok: false, entries: [] };
  const entries = value.filter(isClockJournalEntry);
  return { ok: entries.length === value.length, entries };
}

export async function loadClockJournalStrict(): Promise<{
  ok: boolean; entries: ClockJournalEntry[];
}> {
  try {
    const value = await transact(['kv'], 'readonly', (tx) => (
      requestToPromise(tx.objectStore('kv').get(CLOCK_JOURNAL_KEY))));
    return parseClockJournal(value);
  } catch { return { ok: false, entries: [] }; }
}

export async function loadClockJournal(): Promise<ClockJournalEntry[]> {
  return (await loadClockJournalStrict()).entries;
}

function dedupeClockJournal(
  entries: readonly ClockJournalEntry[],
): ClockJournalEntry[] {
  const byKey = new Map<string, ClockJournalEntry>();
  for (const entry of entries) {
    byKey.set(`${entry.receivedAt}|${entry.rawDate}|${entry.rawTimestamp}`, entry);
  }
  return [...byKey.values()]
    .sort((a, b) => a.receivedAt - b.receivedAt)
    .slice(-CLOCK_JOURNAL_MAX);
}

/**
 * Lecture-modification-écriture en une seule transaction IndexedDB :
 * un ajout et une fusion simultanés ne peuvent plus lire le même état
 * puis s'écraser l'un l'autre. Si le journal local est illisible ou
 * contient une entrée invalide, rien n'est écrit et seules les entrées
 * de repli sont rendues, à afficher sans prétendre qu'elles sont
 * sauvées. Si l'écriture échoue, la série calculée est rendue avec
 * ok=false, pour l'affichage de session seulement.
 */
async function updateClockJournal(
  transform: (local: ClockJournalEntry[]) => ClockJournalEntry[],
  fallback: ClockJournalEntry[],
): Promise<{ ok: boolean; entries: ClockJournalEntry[] }> {
  let computed: ClockJournalEntry[] | null = null;
  try {
    const result = await transact(['kv'], 'readwrite', async (tx) => {
      const value = await requestToPromise(
        tx.objectStore('kv').get(CLOCK_JOURNAL_KEY));
      const local = parseClockJournal(value);
      if (!local.ok) return { ok: false, entries: fallback };
      computed = transform(local.entries);
      tx.objectStore('kv').put(computed, CLOCK_JOURNAL_KEY);
      return { ok: true, entries: computed };
    });
    return result;
  } catch {
    return { ok: false, entries: computed ?? fallback };
  }
}

/** Fusionne un journal restauré avec le journal local, borné et dédupliqué. */
export async function mergeClockJournal(
  restored: readonly ClockJournalEntry[],
): Promise<{ ok: boolean; entries: ClockJournalEntry[] }> {
  return updateClockJournal(
    (local) => dedupeClockJournal([...local, ...restored]),
    dedupeClockJournal(restored));
}

/** Date du dernier export de sauvegarde lancé (pas une preuve de conservation). */
export function loadLastBackupExportAt(): number | null {
  try {
    const value = Number(localStorage.getItem(LAST_BACKUP_EXPORT_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}

export function saveLastBackupExportAt(at: number): void {
  try { localStorage.setItem(LAST_BACKUP_EXPORT_KEY, String(at)); } catch { /* affichage */ }
}

/**
 * Ajoute une entrée au journal persistant. ok=false si la lecture ou
 * l'écriture échoue : dans ce cas rien n'est écrasé, et les entrées
 * rendues sont à afficher comme non enregistrées, pas comme sauvées.
 * Lecture échouée : seule la nouvelle entrée est rendue, l'appelant
 * garde son journal affiché et y fusionne cette entrée.
 */
export async function appendClockJournalEntry(
  entry: ClockJournalEntry,
): Promise<{ ok: boolean; entries: ClockJournalEntry[] }> {
  return updateClockJournal(
    (local) => appendClockJournal(local, entry), [entry]);
}

// --- Journal décisions mode 2 : stockage typé, NON branché à l'UI ---
// Conception retenue : IndexedDB, store kv, clé decision-logs-v1.
// Ces fonctions ne sont appelées nulle part dans l'interface au
// 22/12/2026 : aucun journal n'est en service, aucune décision n'est
// persistée par l'application. Le branchement devra ajouter appels,
// mode dégradé visible, export et test téléphone avant de changer le
// wording affiché.
export async function loadDecisionJournal(): Promise<{
  ok: boolean; journal: DecisionJournal; discarded: number;
}> {
  try {
    const value = await transact(['kv'], 'readonly', (tx) => (
      requestToPromise(tx.objectStore('kv').get(DECISION_LOGS_KEY))));
    const parsed = parseDecisionJournal(value);
    return { ok: true, journal: parsed.journal, discarded: parsed.discarded };
  } catch {
    return { ok: false, journal: { executions: [], lines: [] }, discarded: 0 };
  }
}

export async function saveDecisionJournal(
  journal: DecisionJournal,
): Promise<{ ok: boolean }> {
  try {
    await transact(['kv'], 'readwrite', async (tx) => {
      tx.objectStore('kv').put(journal, DECISION_LOGS_KEY);
    });
    return { ok: true };
  } catch { return { ok: false }; }
}

/**
 * Fusionne puis enregistre. Si la lecture échoue, on n'écrase pas un
 * journal existant illisible : ok=false, mode dégradé à afficher par
 * l'appelant quand le branchement existera.
 */
export async function appendDecisionJournal(
  incoming: DecisionJournal,
): Promise<{ ok: boolean; journal: DecisionJournal; discarded: number }> {
  const loaded = await loadDecisionJournal();
  if (!loaded.ok) return { ok: false, journal: incoming, discarded: 0 };
  const journal = mergeDecisionJournal(loaded.journal, incoming);
  const saved = await saveDecisionJournal(journal);
  return { ok: saved.ok, journal, discarded: loaded.discarded };
}
