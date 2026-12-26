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
  /** Trame invalide injectée juste avant la ligne d'index donné. */
  invalidBeforeRow?: number;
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
      historyDrainSilenceMs: 0, historyDrainSafetyMs: 0,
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
          if (flood.invalidBeforeRow === i) transfer.handleInvalid('checksum', 182);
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
    expect(logs.some((l) => l.includes('pas de borne fiable'))).toBe(true);
    expect(logs.some((l) => l.includes('arrêt à la borne'))).toBe(false);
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

  it('partielle absente d’une traversée complète propre : abandonnée, conservée, arrêt rapide ensuite', async () => {
    // Cas réel 14/12/2026 : 24 partielles après une traversée 0 incident
    // (800 certifiées) — plus dans le tampon, jamais certifiables.
    // Depuis le segment borné, seul « Tout retélécharger » traverse
    // tout et peut prouver l'absence ; le transfert normal s'arrête
    // à la borne et conserve la partielle sous la borne.
    const seed = [
      ...DATES_10.slice(0, 3).map(([date, counter]) => seedRow(date, counter, false)),
      seedRow('01/11/2025 10:00:00', 10, true),
    ];
    const { transfer, logs } = makeTransfer(seed, {
      announced: 824, rows: rows10.slice(0, 3),
    });
    await transfer.download({ full: true });
    let snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(3);
    expect(snap.store.rows).toHaveLength(4); // abandonnée conservée
    const old = snap.store.rows.find((r) => r.date.startsWith('01/11'));
    expect(old?.partial).toBe(true);
    expect(old?.abandoned).toBe(true);
    expect(snap.message).toContain('1 partielle(s) abandonnée(s)');

    // Transfert suivant : arrêt rapide à la borne.
    await transfer.download();
    snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(3); // 3 certifiées consécutives, arrêt
    expect(logs.some((l) => l.includes('arrêt à la borne'))).toBe(true);
  });

  it('cas réel 15/12/2026 : 803 certifiées / 43 partielles, arrêt à la borne, segment certifié', async () => {
    // Réduit fidèlement : 803 certifiées plausibles, 43 partielles
    // anciennes sous la borne. Avant : traversée complète lacunaire,
    // partielles 30 → 43. Maintenant : arrêt après 2 nouvelles +
    // 3 certifiées de borne, partielles conservées sans bloquer.
    const fmtDate = (d: Date): string => {
      const p = (n: number): string => String(n).padStart(2, '0');
      return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} `
        + `${p(d.getHours())}:${p(d.getMinutes())}:00`;
    };
    const top = new Date(2026, 11, 1, 10, 0, 0);
    const certified = Array.from({ length: 803 }, (_, i) => {
      const d = new Date(top.getTime() - i * 3_600_000);
      return seedRow(fmtDate(d), 220, false);
    });
    const partials = Array.from({ length: 43 }, (_, i) => {
      const d = new Date(top.getTime() - (900 + i) * 3_600_000);
      return seedRow(fmtDate(d), 180, true);
    });
    const flood = [
      { date: fmtDate(new Date(top.getTime() + 2 * 3_600_000)), counter: 220 },
      { date: fmtDate(new Date(top.getTime() + 3_600_000)), counter: 220 },
      ...certified.slice(0, 3).map((r) => ({ date: r.date, counter: 220 })),
      { date: certified[10]!.date, counter: 220 },
    ];
    const { transfer, logs } = makeTransfer([...certified, ...partials],
      { announced: 824, rows: flood });
    await transfer.download();
    const snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(5); // 2 nouvelles + borne de 3, arrêt
    expect(snap.newRows).toBe(2);
    expect(snap.store.rows).toHaveLength(848);
    expect(snap.store.rows.filter((r) => r.partial)).toHaveLength(43);
    expect(snap.message).toContain('segment jusqu’à la borne certifié');
    expect(snap.message).toContain('43 partielle(s) ancienne(s) conservée(s) sous la borne');
    expect(logs.some((l) => l.includes('arrêt dès la borne fiable'))).toBe(true);
  });

  it('segment lacunaire avant la borne : non certifié, reprise courte certifie', async () => {
    const seed = [
      seedRow('05/01/2026 10:00:00', 45, true),
      ...DATES_10.slice(0, 3).map(([date, counter]) => seedRow(date, counter, false)),
    ];
    const flood = [
      { date: '06/01/2026 10:00:00', counter: 46 },
      { date: '05/01/2026 10:00:00', counter: 45 },
      ...rows10.slice(0, 4),
    ];
    const { transfer, logs } = makeTransfer(seed,
      { announced: 824, rows: flood, invalidBeforeRow: 1 });
    await transfer.download();
    let snap = transfer.snapshot();
    // Arrêt à la borne malgré la lacune, sans traverser sous la borne.
    expect(snap.receivedRows).toBe(5);
    expect(snap.message).toContain('segment lacunaire non certifié');
    expect(snap.store.rows.find((r) => r.date.startsWith('06/01'))?.partial).toBe(true);
    expect(snap.store.rows.find((r) => r.date.startsWith('05/01'))?.partial).toBe(true);
    // Les certifiées de borne ne sont pas rétrogradées.
    expect(snap.store.rows.find((r) => r.date.startsWith('04/01'))?.partial).toBe(false);

    // Reprise : même segment court, propre cette fois, certifié.
    const clean = makeTransfer(snap.store.rows, { announced: 824, rows: flood });
    await clean.transfer.download();
    snap = clean.transfer.snapshot();
    expect(snap.receivedRows).toBe(5);
    expect(snap.message).toContain('segment jusqu’à la borne certifié');
    expect(snap.store.rows.every((r) => !r.partial)).toBe(true);
    expect(logs.some((l) => l.includes('segment lacunaire'))).toBe(true);
  });

  it('partielle sous la borne : conservée, comptée, ne bloque pas l’arrêt', async () => {
    const seed = [
      ...DATES_10.slice(0, 3).map(([date, counter]) => seedRow(date, counter, false)),
      seedRow('01/11/2025 10:00:00', 10, true),
    ];
    const { transfer } = makeTransfer(seed, {
      announced: 824,
      rows: [
        { date: '05/01/2026 10:00:00', counter: 45 },
        ...rows10.slice(0, 4),
        { date: '01/11/2025 10:00:00', counter: 10 },
      ],
    });
    await transfer.download();
    const snap = transfer.snapshot();
    expect(snap.receivedRows).toBe(4); // 1 nouvelle + borne de 3
    const old = snap.store.rows.find((r) => r.date.startsWith('01/11'));
    expect(old?.partial).toBe(true);
    expect(old?.abandoned).toBeUndefined(); // absence non prouvée, pas abandonnée
    expect(snap.message).toContain('1 partielle(s) ancienne(s) conservée(s) sous la borne');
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

describe('restauration historique refusée', () => {
  it('ne compte pas les lignes refusées comme écartées invalides', async () => {
    const { transfer } = makeTransfer([], { announced: 0, rows: [] });
    const first = transfer.restoreLines([line('04/01/2026 10:00:00', 44)], null);
    const refused = await transfer.restoreLines([line('03/01/2026 10:00:00', 43)], null);
    await first;
    expect(refused.refused).toBeTruthy();
    expect(refused.rejected).toBe(0);
  });
});

describe('drainage du flood résiduel : plafond ou silence, horloge injectée', () => {
  // Régression 26/12/2026 : le test de session « flood résiduel sans fin »
  // échouait par intermittence en couverture. Cause cherchée dans le code :
  // si le contrôle du drainage n'a lieu qu'après le plafond ET après le
  // retour du silence, le message choisi était « terminé » alors que des
  // fragments arrivaient encore après le plafond. Ici aucun minuteur réel
  // ne décide : l'horloge injectée fixe chaque instant.
  async function cancelledTransfer() {
    let now = 1_000_000;
    const logs: string[] = [];
    const memory = new Map<string, string>();
    const transfer = new HistoryTransfer({
      now: () => now,
      timeouts: {
        historyInactivityMs: 60_000, historyNoLineMs: 60_000, historyMaxMs: 60_000,
        historyDrainSilenceMs: 90, historyDrainSafetyMs: 150,
        historyFirstLineMs: 60_000, historyResponseMs: 1_000,
      },
      storage: {
        getItem: (k) => memory.get(k) ?? null,
        setItem: (k, v) => { memory.set(k, v); },
        removeItem: (k) => { memory.delete(k); },
      },
      log: (_step, message) => { logs.push(message); },
      emit: () => undefined,
      // La préparation ne répond jamais : le transfert reste actif
      // jusqu'à l'annulation, qui arme le drainage résiduel.
      writeFrameAndWait: () => new Promise<null>(() => { /* pendante */ }),
      isConnected: () => true,
      generation: () => 1,
      isPolling: () => false,
      acquireWakeLock: () => undefined,
      releaseWakeLock: () => undefined,
      markValidFrame: () => undefined,
      onTransferFinished: () => undefined,
    });
    void transfer.download();
    for (let i = 0; i < 50 && !transfer.active; i++) {
      await new Promise((r) => { setTimeout(r, 1); });
    }
    expect(transfer.active).toBe(true);
    transfer.cancel();
    const feedResidual = (): void => {
      transfer.handleHistoryFrame({
        kind: 'history', valid: true, length: 116,
        sequence: 50, chunkIndex: 0, blockType: 0, payload: latin1('\n01/01/2026 10:00:00;1;'),
      }, 116);
    };
    return { transfer, logs, feedResidual, advance: (ms: number) => { now += ms; } };
  }

  it('fragments encore après le plafond, contrôle tardif silence revenu : plafond dit, pas « terminé »', async () => {
    const { transfer, logs, feedResidual, advance } = await cancelledTransfer();
    advance(10); feedResidual();
    advance(190); feedResidual(); // t+200 : flood encore actif après le plafond de 150
    advance(200); // t+400 : silence revenu, premier contrôle seulement maintenant
    expect(transfer.drainingResidual()).toBe(false);
    expect(logs.some((l) => l.includes('plafond de sécurité de drainage'))).toBe(true);
    expect(logs.some((l) => l.includes('flood résiduel terminé'))).toBe(false);
  });

  it('flood arrêté avant le plafond : « terminé », pas plafond, même contrôle après le plafond', async () => {
    const { transfer, logs, feedResidual, advance } = await cancelledTransfer();
    advance(10); feedResidual();
    advance(290); // t+300 : silence et plafond tous deux dépassés, dernier fragment avant le plafond
    expect(transfer.drainingResidual()).toBe(false);
    expect(logs.some((l) => l.includes('flood résiduel terminé'))).toBe(true);
    expect(logs.some((l) => l.includes('plafond de sécurité de drainage'))).toBe(false);
  });
});
