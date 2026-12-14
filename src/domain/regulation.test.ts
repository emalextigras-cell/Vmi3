import { describe, expect, it } from 'vitest';
import type { VmiRecord } from './records';
import { prepareRows } from './quality';
import {
  applyAnalysisFloor, dailyProgramme, nominalAirflow,
  parseAnalysisFloor, parseOpenMeteo, parseThresholds,
  regulationSummary, summarizeBySeasonMode,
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
    const off = applyAnalysisFloor(records, {
      enabled: false, date: '2026-10-11',
    });
    expect(off.excludedCount).toBe(0);
    expect(off.kept).toHaveLength(3);
  });

  it('Saison 0 (été documenté) jamais exclue : épisode chaud réel, pas usine', () => {
    // Bloc observé chez Alexis : compteur 159-162 j entre deux blocs
    // Saison 2, air entrant chaud. Aucun critère sûr ne distingue de
    // vrais essais d'usine par le code Saison : on n'exclut pas, le
    // vrai été ne doit pas disparaître des analyses.
    const records = [
      record({ t: base, seasonCode: 0, incomingTemp: 24, durationDays: 160 }),
      record({ t: base + H, seasonCode: 1 }),
    ];
    const floored = applyAnalysisFloor(records, parseAnalysisFloor(null));
    expect(floored.kept).toHaveLength(2);
    expect(floored.excludedCount).toBe(0);
    // Ancien réglage stocké avec l'exclusion Saison 0 : ignoré.
    const legacy = parseAnalysisFloor(
      '{"enabled":true,"date":"2026-10-11","excludeFactorySeason":true}');
    expect(applyAnalysisFloor(records, legacy).kept).toHaveLength(2);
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
    // Part = part des relevés (4 mode 1 sur 6), pas une part du temps.
    expect(summary.modes[0]!.share).toBeCloseTo(4 / 6);
    expect(summary.modes[0]!.tiers.find((t) => t.speed === 3)!.share)
      .toBeCloseTo(2 / 4);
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

describe('programme : fenêtres d’essai réelles et débit nominal', () => {
  const rows = prepareRows(
    Array.from({ length: 8 }, (_, i) => record({ t: base - (7 - i) * H }))).rows;

  it('table mode + palier établie, mode 3 inconnu jamais extrapolé', () => {
    expect(nominalAirflow(1)).toBe(121);
    expect(nominalAirflow(2)).toBe(151);
    expect(nominalAirflow(1, 2)).toBe(74);
    expect(nominalAirflow(2, 1)).toBe(84);
    expect(nominalAirflow(3)).toBeNull();
  });

  it('montée bornée à 4 h dans le programme même, puis mode 1', () => {
    // Air doux assez sec : ΔHA ~ +2, mode 2 favorable sur 24 h.
    const programme = dailyProgramme(rows, forecast(8, 80), DEFAULT_THRESHOLDS, base);
    expect(programme.windows[0]!.mode).toBe(2);
    expect(programme.windows[0]!.end - programme.windows[0]!.start).toBe(4 * H);
    expect(programme.windows[0]!.nominalAirflow).toBe(151);
    expect(programme.windows[0]!.renewalPerHour).toBeCloseTo(151 / 337, 3);
    expect(programme.windows[1]!.mode).toBe(1);
    expect(programme.windows[1]!.start).toBe(base + 4 * H);
    expect(programme.windows[1]!.nominalAirflow).toBe(121);
    expect(programme.windows[1]!.reason).toContain('retour au mode habituel');
    const span = programme.windows.reduce((sum, w) => sum + (w.end - w.start), 0);
    expect(span).toBe(24 * H);
  });

  it('mode 3 proposé : débit nominal inconnu, étiqueté tel quel', () => {
    const programme = dailyProgramme(rows, forecast(12, 20), DEFAULT_THRESHOLDS, base);
    const mode3 = programme.windows.find((w) => w.mode === 3);
    expect(mode3).toBeDefined();
    expect(mode3!.nominalAirflow).toBeNull();
    expect(mode3!.renewalPerHour).toBeNull();
    expect(mode3!.end - mode3!.start).toBeLessThanOrEqual(4 * H);
  });
});

describe('programme : moyennes de fenêtre exactes', () => {
  const rows = prepareRows(
    Array.from({ length: 8 }, (_, i) => record({ t: base - (7 - i) * H }))).rows;
  const varying = (temps: number[], rhPct: number): Forecast => ({
    fetchedAt: base,
    hours: Array.from({ length: 30 }, (_, i) => ({
      t: base + i * H, tempC: temps[i % temps.length]!, rhPct,
    })),
  });

  it('fenêtre mode 1 fusionnée : moyenne arithmétique, pas récursive', () => {
    // -10/-6/-2/+2 répétés, tous sous le seuil froid : une fenêtre
    // 24 h, moyenne exacte -4 °C (la récursive (a+b)/2 donnerait
    // une valeur pondérée vers les dernières heures, ≠ -4).
    const programme = dailyProgramme(
      rows, varying([-10, -6, -2, 2], 60), DEFAULT_THRESHOLDS, base);
    expect(programme.windows).toHaveLength(1);
    expect(programme.windows[0]!.outdoorTempC).toBeCloseTo(-4, 10);
    expect(programme.windows[0]!.outdoorRhPct).toBeCloseTo(60, 10);
  });

  it('essai plafonné à 4 h : moyennes des heures affichées seulement', () => {
    // 7/8/9/10 °C à 80 % HR : mode 2 favorable sur 24 h. Fenêtre
    // d'essai = 4 premières heures (moyenne 8,5), retour mode 1 =
    // 20 heures restantes (moyenne 8,5 aussi, motif répété), et
    // ΔHA moyen exact sur ces heures, pas sur la fenêtre d'origine.
    const programme = dailyProgramme(
      rows, varying([7, 8, 9, 10], 80), DEFAULT_THRESHOLDS, base);
    expect(programme.windows).toHaveLength(2);
    expect(programme.windows[0]!.mode).toBe(2);
    expect(programme.windows[0]!.outdoorTempC).toBeCloseTo(8.5, 10);
    expect(programme.windows[1]!.mode).toBe(1);
    expect(programme.windows[1]!.outdoorTempC).toBeCloseTo(8.5, 10);
    expect(programme.windows[0]!.expectedDeltaHa)
      .toBeCloseTo(programme.windows[1]!.expectedDeltaHa!, 10);
  });
});

describe('comparaison par saison, puis par mode', () => {
  it('sépare les saisons, dit les modes absents, refuse la fausse conclusion', () => {
    const records = [
      // Saison 1 : mode 1 seul, hiver froid.
      ...Array.from({ length: 30 }, (_, i) =>
        record({ t: base + i * H, seasonCode: 1, mode: 1, incomingTemp: 6, salonHumidity: 48 })),
      // Saison 2 : mode 2 seul, intersaison douce et humide.
      ...Array.from({ length: 30 }, (_, i) =>
        record({
          t: base + (100 + i) * H, seasonCode: 2, mode: 2, airflow: 151,
          incomingTemp: 13, salonHumidity: 65,
        })),
      record({ t: base + 200 * H, seasonCode: null }),
      record({ t: base + 201 * H, seasonCode: 0, incomingTemp: 24 }),
    ];
    const comparison = summarizeBySeasonMode(prepareRows(records).rows);
    expect(comparison.unknownSeasonCount).toBe(1);
    // Saison 0 est une saison comme les autres, jamais exclue.
    expect(comparison.seasons.map((s) => s.season)).toEqual([0, 1, 2]);
    expect(comparison.seasons[0]!.modes[0]!.count).toBe(1);
    expect(comparison.seasons[1]!.modes.map((m) => m.mode)).toEqual([1]);
    expect(comparison.seasons[1]!.absentModes).toEqual([2, 3]);
    expect(comparison.seasons[1]!.comparable).toBe(false);
    expect(comparison.seasons[1]!.comparabilityNote).toContain('Non comparable');
    expect(comparison.seasons[2]!.modes[0]!.medianIncomingTemp).toBe(13);
    expect(comparison.seasons[2]!.modes[0]!.medianSalonRh).toBe(65);
  });

  it('conditions proches et effectifs suffisants : comparable, descriptif', () => {
    const records = [
      ...Array.from({ length: 30 }, (_, i) =>
        record({ t: base + i * H, seasonCode: 1, mode: 1, incomingTemp: 8, salonHumidity: 50 })),
      ...Array.from({ length: 30 }, (_, i) =>
        record({
          t: base + (100 + i) * H, seasonCode: 1, mode: 2, airflow: 151,
          incomingTemp: 9, salonHumidity: 52,
        })),
    ];
    const comparison = summarizeBySeasonMode(prepareRows(records).rows);
    expect(comparison.seasons).toHaveLength(1);
    expect(comparison.seasons[0]!.comparable).toBe(true);
    expect(comparison.seasons[0]!.absentModes).toEqual([3]);
  });

  it('conditions trop différentes dans une saison : non comparable dit', () => {
    const records = [
      ...Array.from({ length: 30 }, (_, i) =>
        record({ t: base + i * H, seasonCode: 1, mode: 1, incomingTemp: 4, salonHumidity: 45 })),
      ...Array.from({ length: 30 }, (_, i) =>
        record({
          t: base + (100 + i) * H, seasonCode: 1, mode: 2, airflow: 151,
          incomingTemp: 14, salonHumidity: 68,
        })),
    ];
    const comparison = summarizeBySeasonMode(prepareRows(records).rows);
    expect(comparison.seasons[0]!.comparable).toBe(false);
    expect(comparison.seasons[0]!.comparabilityNote).toContain('trop différentes');
  });
});
