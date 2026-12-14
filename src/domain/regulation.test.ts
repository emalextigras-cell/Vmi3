import { describe, expect, it } from 'vitest';
import type { VmiRecord } from './records';
import { prepareRows } from './quality';
import {
  applyAnalysisFloor, dailyProgramme, detectModeWindows,
  mergeProposedWindows, parseAnalysisFloor, parseOpenMeteo,
  parseProposedWindows, parseThresholds, regulationSummary,
  DEFAULT_THRESHOLDS, type Forecast,
} from './regulation';

function record(partial: Partial<VmiRecord>): VmiRecord {
  return {
    t: new Date(2026, 11, 14, 10).getTime(), rawDate: '14/12/2026 10:00:00',
    reconstructed: false, event: 0, mode: 1, consRes: 4, consHydroR: 0,
    consTmax: 25, seasonCode: 1, systemStateCode: 4, failureCode: 0,
    speedCode: 3, airflow: 121, rpm: 1365, pwm: 346, volume: 337,
    durationDays: 220, filterIndexPct: 90, motorPressure: 11.2,
    filterDays: 206, consDp: 112, preheatDutyPct: 0, bypassPosition: 0,
    trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null,
    assistantAttenuation: null, assistantAbsent: false, softwareVersion: null,
    outdoorTemp: 9, probeTemp: 9, probeHumidity: 80, incomingTemp: 9,
    incomingHumidity: 80, salonTemp: 20, salonHumidity: 50, source: 'ble',
    ...partial,
  };
}

const H = 3_600_000;
const base = new Date(2026, 11, 14, 10).getTime();

describe('plancher d’analyse réversible', () => {
  it('exclut avant le 11/10/2026 par défaut, compte, ne détruit rien', () => {
    const records = [
      record({ t: new Date(2026, 2, 11).getTime() }),
      record({ t: new Date(2026, 9, 11).getTime() }),
      record({ t: base }),
    ];
    const floored = applyAnalysisFloor(records, parseAnalysisFloor(null));
    expect(floored.excludedCount).toBe(1);
    expect(floored.kept).toHaveLength(2);
    expect(records).toHaveLength(3);
    const off = applyAnalysisFloor(records, { enabled: false, date: '2026-10-11' });
    expect(off.excludedCount).toBe(0);
    expect(off.kept).toHaveLength(3);
  });
});

describe('résumé Régulation', () => {
  it('paliers par mode, transitions même mode, Event 1, débit pondéré', () => {
    const records = [
      record({ t: base, mode: 1, speedCode: 3, airflow: 121 }),
      record({ t: base + H, mode: 1, speedCode: 3, airflow: 121 }),
      record({ t: base + 2 * H, mode: 1, speedCode: 4, airflow: 151, event: 1, salonHumidity: 62 }),
      record({ t: base + 3 * H, mode: 1, speedCode: 2, airflow: 74, event: 1, salonHumidity: 40 }),
      record({ t: base + 4 * H, mode: 2, speedCode: 3, airflow: 151 }),
      record({ t: base + 5 * H, mode: 2, speedCode: 3, airflow: 151 }),
    ];
    const summary = regulationSummary(prepareRows(records).rows);
    expect(summary.modes.map((m) => m.mode)).toEqual([1, 2]);
    expect(summary.modes[0]!.tiers.map((t) => t.speed)).toEqual([2, 3, 4]);
    expect(summary.modes[0]!.weightedAirflow).toBeGreaterThan(100);
    expect(summary.transitions).toBe(2);
    expect(summary.up.count).toBe(1);
    expect(summary.down.count).toBe(1);
    expect(summary.up.salonRh).toBe(62);
    expect(summary.event1Transitions).toBe(2);
  });
});

describe('météo Open-Meteo', () => {
  it('parse la réponse horaire, rejette les formes invalides', () => {
    const forecast = parseOpenMeteo({
      hourly: {
        time: ['2026-12-14T10:00', '2026-12-14T11:00'],
        temperature_2m: [9.1, 10.2],
        relative_humidity_2m: [80, 75],
      },
    }, base);
    expect(forecast?.hours).toHaveLength(2);
    expect(forecast?.hours[0]?.tempC).toBe(9.1);
    expect(parseOpenMeteo(null)).toBeNull();
    expect(parseOpenMeteo({ hourly: { time: 'x' } })).toBeNull();
  });
});

function forecast(tempC: number, rhPct: number): Forecast {
  return {
    fetchedAt: base,
    hours: Array.from({ length: 30 }, (_, i) => ({ t: base + i * H, tempC, rhPct })),
  };
}

describe('programme journalier modes 1/2/3 et garde-fous', () => {
  const rows = prepareRows(
    Array.from({ length: 8 }, (_, i) => record({ t: base - (7 - i) * H }))).rows;

  it('air extérieur sec et doux : fenêtres mode 2 ou 3 avec raison', () => {
    const programme = dailyProgramme(rows, forecast(12, 40), DEFAULT_THRESHOLDS, base);
    expect(programme.source).toBe('meteo');
    expect(programme.windows.some((w) => w.mode >= 2)).toBe(true);
    expect(programme.windows[0]!.reason).toContain('ΔHA attendu');
  });

  it('froid extérieur -10 °C : jamais de montée, mode 1 partout', () => {
    const programme = dailyProgramme(rows, forecast(-10, 60), DEFAULT_THRESHOLDS, base);
    expect(programme.windows.every((w) => w.mode === 1)).toBe(true);
    expect(programme.windows[0]!.reason).toContain('seuil froid');
  });

  it('salon froid : bloqueur affiché, mode 1 partout', () => {
    const cold = prepareRows(Array.from({ length: 8 }, (_, i) =>
      record({ t: base - (7 - i) * H, salonTemp: 16 }))).rows;
    const programme = dailyProgramme(cold, forecast(12, 40), DEFAULT_THRESHOLDS, base);
    expect(programme.blockers.length).toBeGreaterThan(0);
    expect(programme.windows.every((w) => w.mode === 1)).toBe(true);
  });

  it('air saturé doux à faible écart : mode 1', () => {
    const programme = dailyProgramme(rows, forecast(14, 99), DEFAULT_THRESHOLDS, base);
    expect(programme.windows.every((w) => w.mode === 1)).toBe(true);
  });

  it('sans réseau : repli historique explicite, programme complet 24 h', () => {
    const programme = dailyProgramme(rows, null, DEFAULT_THRESHOLDS, base);
    expect(programme.source).toBe('historique');
    const span = programme.windows.reduce((sum, w) => sum + (w.end - w.start), 0);
    expect(span).toBe(24 * H);
  });

  it('seuils réglables : seuil froid abaissé autorise la montée', () => {
    const thresholds = parseThresholds(JSON.stringify({ minOutdoorTempC: -15 }));
    const programme = dailyProgramme(rows, forecast(-10, 60), thresholds, base);
    expect(programme.windows.some((w) => w.mode >= 2)).toBe(true);
  });
});

describe('fenêtres mode 2/3 détectées automatiquement', () => {
  it('détecte début, fin, durée et conditions avant/pendant/après sans marquage', () => {
    const records = [
      record({ t: base - 2 * H, mode: 1, salonHumidity: 55 }),
      record({ t: base - H, mode: 1, salonHumidity: 55 }),
      record({ t: base, mode: 2, airflow: 151, salonHumidity: 52 }),
      record({ t: base + H, mode: 2, airflow: 151, salonHumidity: 50 }),
      record({ t: base + 2 * H, mode: 2, airflow: 151, salonHumidity: 48 }),
      record({ t: base + 3 * H, mode: 1, salonHumidity: 47 }),
      record({ t: base + 4 * H, mode: 1, salonHumidity: 46 }),
    ];
    const windows = detectModeWindows(prepareRows(records).rows);
    expect(windows).toHaveLength(1);
    const w = windows[0]!;
    expect(w.mode).toBe(2);
    expect(w.start).toBe(base);
    expect(w.end).toBe(base + 2 * H);
    expect(w.durationMs).toBe(2 * H);
    expect(w.readings).toBe(3);
    expect(w.ongoing).toBe(false);
    expect(w.before.salonRh).toBe(55);
    expect(w.during.salonRh).toBe(50);
    expect(w.after.salonRh).toBe(46.5);
    expect(w.proposed).toBe(false);
  });

  it('sépare les fenêtres par trou > 3 h ou changement de mode, plus récentes d’abord', () => {
    const records = [
      record({ t: base, mode: 2, airflow: 151 }),
      record({ t: base + 5 * H, mode: 2, airflow: 151 }),
      record({ t: base + 6 * H, mode: 3, airflow: 193 }),
      record({ t: base + 7 * H, mode: 1 }),
    ];
    const windows = detectModeWindows(prepareRows(records).rows);
    expect(windows.map((w) => w.mode)).toEqual([3, 2, 2]);
    expect(windows[2]!.readings).toBe(1);
    expect(windows[2]!.durationMs).toBe(0);
  });

  it('fenêtre encore ouverte au dernier relevé : ongoing, après vide', () => {
    const records = [
      record({ t: base, mode: 1 }),
      record({ t: base + H, mode: 3, airflow: 193 }),
    ];
    const windows = detectModeWindows(prepareRows(records).rows);
    expect(windows[0]!.ongoing).toBe(true);
    expect(windows[0]!.after.readings).toBe(0);
    expect(windows[0]!.after.salonRh).toBeNull();
  });

  it('étiquette seulement une fenêtre proposée avant son début', () => {
    const records = [
      record({ t: base, mode: 2, airflow: 151 }),
      record({ t: base + H, mode: 2, airflow: 151 }),
      record({ t: base + 2 * H, mode: 1 }),
    ];
    const rows = prepareRows(records).rows;
    const proposedBefore = [{
      start: base, end: base + 4 * H, mode: 2 as const, recordedAt: base - H,
    }];
    expect(detectModeWindows(rows, proposedBefore)[0]!.proposed).toBe(true);
    const proposedAfter = [{ ...proposedBefore[0]!, recordedAt: base + H }];
    expect(detectModeWindows(rows, proposedAfter)[0]!.proposed).toBe(false);
    const otherMode = [{ ...proposedBefore[0]!, mode: 3 as const }];
    expect(detectModeWindows(rows, otherMode)[0]!.proposed).toBe(false);
  });

  it('historise les propositions du programme, fusionne et purge', () => {
    const programme = dailyProgramme(
      prepareRows(Array.from({ length: 8 }, (_, i) =>
        record({ t: base - (7 - i) * H }))).rows,
      forecast(12, 40), DEFAULT_THRESHOLDS, base);
    const merged = mergeProposedWindows([], programme.windows, base);
    expect(merged.length).toBeGreaterThan(0);
    expect(merged.every((w) => w.mode === 2 || w.mode === 3)).toBe(true);
    // Même programme reproposé plus tard : pas de doublon, première date gardée.
    const again = mergeProposedWindows(merged, programme.windows, base + H);
    expect(again).toEqual(merged);
    // Proposition trop ancienne purgée.
    const stale = mergeProposedWindows(
      [{ start: base - 100 * 24 * H, end: base - 99 * 24 * H, mode: 2, recordedAt: base - 100 * 24 * H }],
      [], base);
    expect(stale).toEqual([]);
    expect(parseProposedWindows(JSON.stringify(merged))).toEqual(merged);
    expect(parseProposedWindows('pas du json')).toEqual([]);
    expect(parseProposedWindows(JSON.stringify([{ start: 1 }]))).toEqual([]);
  });
});
