import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryRow } from '../domain/history';
import type {
  ClockJournalLoad, ClockJournalUpdate,
} from '../domain/storage';
import type { VmiNotification } from '../protocol/vmi';

/**
 * Persistance incrémentale pendant le transfert (audit 13/12/2026) :
 * app tuée en plein flood = lignes reçues perdues avant ce correctif,
 * l'enregistrement n'ayant lieu qu'en fin de transfert.
 */
const storage = vi.hoisted(() => ({
  saveBleHistoryRows: vi.fn(),
  loadBleHistory: vi.fn(),
  clearBleHistory: vi.fn(),
  loadClockJournalStrict: vi.fn(async (): Promise<ClockJournalLoad> => ({
    ok: true, entries: [], discarded: 0, invalidOriginalKept: false,
  })),
  repairClockJournal: vi.fn(async (): Promise<ClockJournalUpdate> => ({ ok: true, entries: [] })),
  appendClockJournalEntry: vi.fn(async (entry: unknown) => ({ ok: true, entries: [entry] })),
}));

vi.mock('../domain/storage', () => storage);

import { HistoryTransfer, INCREMENTAL_PERSIST_EVERY } from './history-transfer';

const ok = { ok: true, total: 0, retention: 'ok', storageError: null };
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => { setTimeout(r, 0); });
};

const latin1 = (text: string): Uint8Array =>
  new Uint8Array([...text].map((c) => c.charCodeAt(0) & 0xff));

/** Dates décroissantes uniques, format VMI jj/mm/aaaa hh:mm:ss. */
function dateAt(i: number): string {
  const d = new Date(Date.UTC(2026, 0, 10, 10) - i * 3_600_000);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} `
    + `${p(d.getUTCHours())}:00:00`;
}

function makeTransfer(announced: number, feedFirst: number) {
  let transfer: HistoryTransfer;
  const logs: string[] = [];
  let sequence = 0;
  const feedRow = (i: number): void => {
    sequence++;
    for (let chunk = 0; chunk < 50; chunk += 10) {
      transfer.handleHistoryFrame({
        kind: 'history', valid: true, length: 116,
        sequence, chunkIndex: chunk, blockType: 0,
        payload: latin1(chunk === 0
          ? `\n${dateAt(i)};1;2;3;4;5;6;7;8;9;10;${1000 - i};` : ';'),
      }, 116);
    }
  };
  transfer = new HistoryTransfer({
    now: () => Date.now(),
    timeouts: {
      historyInactivityMs: 60_000, historyNoLineMs: 60_000, historyMaxMs: 60_000,
      historyDrainSilenceMs: 0, historyDrainSafetyMs: 0,
      historyFirstLineMs: 60_000, historyResponseMs: 1_000,
    },
    storage: null,
    log: (_step: string, message: string) => { logs.push(message); },
    emit: () => undefined,
    writeFrameAndWait: async (_frame, kind): Promise<VmiNotification | null> => {
      if (kind === 'history-count') {
        return { kind: 'history-count', count: announced, length: 11 };
      }
      if (kind === 'history') {
        transfer.handleHistoryFrame({
          kind: 'history', valid: true, length: 116,
          sequence: 0, chunkIndex: 0, blockType: 0,
          payload: latin1('Date;Event;Vol\r'),
        }, 116);
        for (let i = 0; i < feedFirst; i++) feedRow(i);
      }
      return null;
    },
    isConnected: () => true,
    generation: () => 1,
    isPolling: () => false,
    acquireWakeLock: () => undefined,
    releaseWakeLock: () => undefined,
    markValidFrame: () => undefined,
    onTransferFinished: () => undefined,
  });
  return { transfer, feedRow, logs };
}

const savedBatches = (): HistoryRow[][] =>
  storage.saveBleHistoryRows.mock.calls.map((call) => call[0] as HistoryRow[]);

beforeEach(() => {
  vi.clearAllMocks();
  storage.loadBleHistory.mockResolvedValue({
    store: { header: null, rows: [] }, storageError: null,
    migratedRows: 0, legacyKept: false,
  });
  storage.saveBleHistoryRows.mockResolvedValue(ok);
  storage.loadClockJournalStrict.mockResolvedValue({
    ok: true, entries: [], discarded: 0, invalidOriginalKept: false,
  });
  storage.repairClockJournal.mockResolvedValue({ ok: true, entries: [] });
});

describe('journal d’horloge au démarrage', () => {
  it('invalide : réparation tentée, avertissement en session, valides affichées', async () => {
    const valid = {
      receivedAt: 1_000, rawDate: 'x', rawTimestamp: 1_000,
      durationDays: null, timeOfDayAdvanceMinutes: 94,
    };
    storage.loadClockJournalStrict.mockResolvedValue({
      ok: false, entries: [valid], discarded: 1, invalidOriginalKept: false,
    });
    storage.repairClockJournal.mockResolvedValue({
      ok: true, entries: [valid], repaired: true, discarded: 1,
    });
    const { transfer, logs } = makeTransfer(0, 0);
    await flush();
    expect(storage.repairClockJournal).toHaveBeenCalledTimes(1);
    expect(transfer.snapshot().clockJournal).toEqual([valid]);
    expect(logs.some((l) => l.includes('AVERTISSEMENT démarrage')
      && l.includes('réparé') && l.includes('original invalide conservé'))).toBe(true);
  });

  it('illisible et réparation impossible : marqué session seulement', async () => {
    storage.loadClockJournalStrict.mockResolvedValue({
      ok: false, entries: [], discarded: 0, invalidOriginalKept: false,
    });
    storage.repairClockJournal.mockResolvedValue({ ok: false, entries: [] });
    const { logs } = makeTransfer(0, 0);
    await flush();
    expect(logs.some((l) => l.includes('AVERTISSEMENT démarrage')
      && l.includes('cette session seulement'))).toBe(true);
  });
});

describe('persistance incrémentale du transfert', () => {
  it('enregistre par lots de 50 lignes partielles avant la fin du transfert', async () => {
    const { transfer, feedRow } = makeTransfer(120, 60);
    const downloading = transfer.download();
    await flush();

    // Toujours en cours, mais 50 lignes déjà dans IndexedDB : si l'app
    // est tuée maintenant, elles survivent (partielles, donc traversées
    // par le prochain transfert pour récupérer les manquantes).
    expect(transfer.snapshot().status).toBe('downloading');
    expect(savedBatches()).toHaveLength(1);
    expect(savedBatches()[0]).toHaveLength(INCREMENTAL_PERSIST_EVERY);
    expect(savedBatches()[0]?.every((r) => r.partial)).toBe(true);

    for (let i = 60; i < 120; i++) feedRow(i);
    await downloading;
    const batches = savedBatches();
    expect(batches.map((b) => b.length)).toEqual([50, 50, 120]);
    // Sauvegarde finale : compteur atteint sans lacune = certifiées.
    expect(batches[2]?.every((r) => !r.partial)).toBe(true);
    expect(transfer.snapshot().store.rows).toHaveLength(120);
  });

  it('la sauvegarde finale attend le lot intermédiaire en vol (annulation)', async () => {
    let release!: (value: typeof ok) => void;
    storage.saveBleHistoryRows.mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve; }));
    const { transfer } = makeTransfer(824, 60);
    const downloading = transfer.download();
    await flush();
    expect(storage.saveBleHistoryRows).toHaveBeenCalledTimes(1);

    transfer.cancel();
    await flush();
    // Pas encore de sauvegarde finale : elle est chaînée derrière le lot.
    expect(storage.saveBleHistoryRows).toHaveBeenCalledTimes(1);

    release(ok);
    await downloading;
    const batches = savedBatches();
    expect(batches.map((b) => b.length)).toEqual([50, 60]);
    expect(batches[1]?.every((r) => r.partial)).toBe(true);
  });

  it('échec intermédiaire visible, réessayé et levé par la sauvegarde finale', async () => {
    storage.saveBleHistoryRows.mockResolvedValueOnce({
      ok: false, total: null, retention: 'ok',
      storageError: 'Enregistrement IndexedDB échoué (plein).',
    });
    const { transfer } = makeTransfer(824, 60);
    const downloading = transfer.download();
    await flush();
    expect(transfer.snapshot().storageError).toContain('intermédiaire');
    expect(transfer.snapshot().storageError).toContain('ne ferme pas');

    transfer.cancel();
    await downloading;
    expect(savedBatches().map((b) => b.length)).toEqual([50, 60]);
    expect(transfer.snapshot().storageError).toBeNull();
  });
});
