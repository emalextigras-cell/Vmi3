import { describe, expect, it } from 'vitest';
import { HistoryTransfer } from './history-transfer';
import { LEGACY_HISTORY_KEY, parseHistoryRow, type HistoryRow } from '../domain/history';
import type { VmiNotification } from '../protocol/vmi';

/**
 * Régressions audit externe 13/12/2026, point 1 : après une coupure de
 * transfert (lignes partielles), le transfert suivant s'arrêtait aux
 * dates déjà connues et ne récupérait jamais les lignes manquantes
 * situées sous la borne.
 */

const line = (date: string, counter: number): string =>
  `${date};1;2;3;4;5;6;7;8;9;10;${counter};`;

function seedRow(date: string, counter: number, partial: boolean): HistoryRow {
  const parsed = parseHistoryRow(line(date, counter));
  if (!parsed) throw new Error(`ligne de test invalide : ${date}`);
  return { ...parsed, partial };
}

const latin1 = (text: string): Uint8Array =>
  new Uint8Array([...text].map((c) => c.charCodeAt(0) & 0xff));

interface FloodSpec {
  announced: number;
  /** Lignes émises par la VMI, ordre décroissant (plus récente d'abord). */
  rows: { date: string; counter: number }[];
}

function makeTransfer(seed: HistoryRow[], flood: FloodSpec) {
  const memory = new Map<string, string>();
  if (seed.length > 0) {
    memory.set(LEGACY_HISTORY_KEY, JSON.stringify({ header: 'Date;Event;Vol', rows: seed }));
  }
  const logs: string[] = [];
  let transfer: HistoryTransfer;
  const feed = (sequence: number, chunkIndex: number, text: string): void => {
    transfer.handleHistoryFrame({
      kind: 'history', valid: true, length: 116,
      sequence, chunkIndex, blockType: 0, payload: latin1(text),
    }, 116);
  };
  transfer = new HistoryTransfer({
    now: () => Date.now(),
    timeouts: {
      historyInactivityMs: 60, historyNoLineMs: 5_000, historyMaxMs: 5_000,
      historyDrainSilenceMs: 0, historyDrainMaxMs: 0,
      historyFirstLineMs: 5_000, historyResponseMs: 1_000,
    },
    storage: {
      getItem: (k) => memory.get(k) ?? null,
      setItem: (k, v) => { memory.set(k, v); },
      removeItem: (k) => { memory.delete(k); },
    },
    log: (_step, message) => { logs.push(message); },
    emit: () => undefined,
    writeFrameAndWait: async (_frame, kind): Promise<VmiNotification | null> => {
      if (kind === 'history-count') {
        return { kind: 'history-count', count: flood.announced, length: 11 };
      }
      if (kind === 'history') {
        feed(0, 0, 'Date;Event;Vol\r');
        flood.rows.forEach((row, i) => {
          for (let chunk = 0; chunk < 50; chunk += 10) {
            feed(i + 1, chunk, chunk === 0 ? `\n${line(row.date, row.counter)}` : ';');
          }
        });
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
  return { transfer, logs };
}

const DATES_10 = [
  ['04/01/2026 10:00:00', 44], ['03/01/2026 10:00:00', 43],
  ['02/01/2026 10:00:00', 42], ['01/01/2026 10:00:00', 41],
  ['31/12/2025 10:00:00', 40], ['30/12/2025 10:00:00', 39],
  ['29/12/2025 10:00:00', 38], ['28/12/2025 10:00:00', 37],
  ['27/12/2025 10:00:00', 36], ['26/12/2025 10:00:00', 35],
] as const;
const rows10 = DATES_10.map(([date, counter]) => ({ date, counter }));

describe('transfert historique : lignes manquées après coupure (audit point 1)', () => {
  it('coupure à 4/10 : le transfert suivant traverse les partielles et récupère les 6 manquantes', async () => {
    const seed = DATES_10.slice(0, 4).map(([date, counter]) => seedRow(date, counter, true));
    const { transfer } = makeTransfer(seed, { announced: 10, rows: rows10 });
    await transfer.download();
    const snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(10);
    expect(snap.store.rows).toHaveLength(10);
    expect(snap.newRows).toBe(6);
    // Compteur annoncé atteint sans lacune : tout devient certifié.
    expect(snap.store.rows.every((r) => !r.partial)).toBe(true);
  });

  it('historique certifié complet : arrêt rapide à la borne, sans tout retélécharger', async () => {
    const seed = DATES_10.slice(0, 3).map(([date, counter]) => seedRow(date, counter, false));
    const { transfer } = makeTransfer(seed, {
      announced: 10,
      rows: [{ date: '05/01/2026 10:00:00', counter: 45 }, ...rows10],
    });
    await transfer.download();
    const snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(4); // 1 nouvelle + 3 connues certifiées, arrêt
    expect(snap.store.rows).toHaveLength(4);
    expect(snap.newRows).toBe(1);
  });

  it('fin de flood propre par inactivité (annoncé = taille du tampon) : lignes certifiées, arrêt rapide ensuite', async () => {
    const seed = DATES_10.slice(0, 3).map(([date, counter]) => seedRow(date, counter, true));
    const { transfer } = makeTransfer(seed, { announced: 824, rows: rows10.slice(0, 3) });
    await transfer.download();
    const snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(3);
    // Silence propre, aucune lacune, liaison vivante : le flood est terminé,
    // même si le compteur annoncé (capacité du tampon) n'est pas atteint.
    expect(snap.store.rows.every((r) => !r.partial)).toBe(true);
  });

  it('« tout retélécharger » : aucun arrêt anticipé, même sur des lignes certifiées', async () => {
    const seed = DATES_10.slice(0, 3).map(([date, counter]) => seedRow(date, counter, false));
    const { transfer } = makeTransfer(seed, { announced: 4, rows: rows10.slice(0, 4) });
    await transfer.download({ full: true });
    const snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(4);
    expect(snap.store.rows).toHaveLength(4);
    expect(snap.newRows).toBe(1);
  });

  it('cas réel 14/12/2026 : partielles récentes + certifiées 2018 éparses, aucun arrêt anticipé', async () => {
    // 798 partielles / 18 certifiées chez Alexis, réduit ici : des
    // partielles récentes coexistent avec 3 certifiées datées 2018
    // (horloge fausse). L'ancien code arrêtait après 6 lignes sur la
    // date 2018 et affichait « ~818 non reçues ».
    const seed = [
      seedRow('13/12/2026 10:00:00', 219, true),
      seedRow('12/12/2026 10:00:00', 218, true),
      seedRow('12/06/2018 08:22:06', 200, false),
      seedRow('11/06/2018 08:22:06', 200, false),
      seedRow('10/06/2018 08:22:06', 200, false),
    ];
    const flood = [
      { date: '14/12/2026 10:00:00', counter: 220 },
      { date: '13/12/2026 10:00:00', counter: 219 },
      { date: '12/12/2026 10:00:00', counter: 218 },
      { date: '12/06/2018 08:22:06', counter: 200 },
      { date: '11/06/2018 08:22:06', counter: 200 },
      { date: '10/06/2018 08:22:06', counter: 200 },
      { date: '09/06/2018 08:22:06', counter: 199 },
    ];
    const { transfer, logs } = makeTransfer(seed, { announced: 824, rows: flood });
    await transfer.download();
    const snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(flood.length);
    expect(snap.newRows).toBe(2);
    expect(snap.store.rows).toHaveLength(7);
    expect(logs.some((l) => l.includes('arrêt anticipé désarmé'))).toBe(true);
    expect(logs.some((l) => l.includes('arrêt à la date déjà connue'))).toBe(false);
    expect(snap.message).toContain('tampon VMI annoncé : 824 emplacements');
    expect(snap.message).not.toContain('non reçue(s)');
  });

  it('date 2018 certifiée seule : jamais de borne d’arrêt sur horloge fausse', async () => {
    const seed = [
      seedRow('12/06/2018 08:22:06', 200, false),
      seedRow('11/06/2018 08:22:06', 200, false),
      seedRow('10/06/2018 08:22:06', 200, false),
    ];
    const flood = [
      { date: '14/12/2026 10:00:00', counter: 220 },
      ...seed.map((r) => ({ date: r.date, counter: 200 })),
      { date: '09/06/2018 08:22:06', counter: 199 },
    ];
    const { transfer } = makeTransfer(seed, { announced: 824, rows: flood });
    await transfer.download();
    expect(transfer.snapshot().receivedRows).toBe(flood.length);
  });

  it('partielle absente d’une traversée propre : abandonnée, conservée, arrêt rapide réarmé ensuite', async () => {
    // Cas réel 14/12/2026 : 24 partielles après une traversée 0 incident
    // (800 certifiées) — plus dans le tampon, jamais certifiables.
    const seed = [
      ...DATES_10.slice(0, 3).map(([date, counter]) => seedRow(date, counter, false)),
      seedRow('01/11/2025 10:00:00', 10, true),
    ];
    const { transfer, logs } = makeTransfer(seed, {
      announced: 824, rows: rows10.slice(0, 3),
    });
    await transfer.download();
    let snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(3);
    expect(snap.store.rows).toHaveLength(4); // abandonnée conservée
    const old = snap.store.rows.find((r) => r.date.startsWith('01/11'));
    expect(old?.partial).toBe(true);
    expect(old?.abandoned).toBe(true);
    expect(snap.message).toContain('1 partielle(s) abandonnée(s)');
    expect(logs.some((l) => l.includes('arrêt anticipé réarmé'))).toBe(true);

    // Transfert suivant : seule l'abandonnée subsiste, arrêt rapide armé.
    await transfer.download();
    snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(3); // 3 certifiées consécutives, arrêt
    expect(logs.some((l) => l.includes('arrêt à la date déjà connue'))).toBe(true);
  });

  it('annulation : aucune partielle abandonnée (absence non prouvée)', async () => {
    const seed = [seedRow('01/11/2025 10:00:00', 10, true)];
    const { transfer } = makeTransfer(seed, { announced: 10, rows: rows10.slice(0, 2) });
    const downloading = transfer.download();
    await new Promise((r) => { setTimeout(r, 20); });
    transfer.cancel();
    await downloading;
    const old = transfer.snapshot().store.rows.find((r) => r.date.startsWith('01/11'));
    expect(old?.partial).toBe(true);
    expect(old?.abandoned).toBeUndefined();
  });

  it('annulation : les lignes reçues restent partielles (pas de certification abusive)', async () => {
    const { transfer } = makeTransfer([], { announced: 10, rows: rows10.slice(0, 2) });
    const downloading = transfer.download();
    await new Promise((r) => { setTimeout(r, 20); });
    transfer.cancel();
    await downloading;
    const snap = transfer.snapshot();
    expect(snap.store.rows).toHaveLength(2);
    expect(snap.store.rows.every((r) => r.partial)).toBe(true);
  });
});
