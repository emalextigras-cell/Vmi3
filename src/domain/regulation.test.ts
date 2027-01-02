import { describe, expect, it } from 'vitest';
import type { VmiRecord } from './records';
import { prepareRows } from './quality';
import {
  applyAnalysisFloor, commitThresholds, dailyProgramme, fetchForecast, forecastAgeLabel, shouldRefreshForecast, nominalAirflow,
  parseAnalysisFloor, parseOpenMeteo, parseThresholds,
  regulationSummary, startVerdict, summarizeBySeasonMode,
  thresholdsDifferFromFrozenBase, thresholdsToDraft, validateThresholdDraft,
  zonedCivilTimeToUtc,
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
    // 10 h Europe/Paris en décembre = 09 h UTC, quel que soit le
    // fuseau du téléphone.
    expect(forecast?.hours[0]?.t).toBe(Date.UTC(2026, 11, 14, 9));
    expect(zonedCivilTimeToUtc(2026, 7, 14, 10, 0, 'Europe/Paris'))
      .toBe(Date.UTC(2026, 6, 14, 8));
    expect(forecastAgeLabel(base, base + 65 * 60_000)).toBe('il y a 1 h 05');
    expect(parseOpenMeteo(null)).toBeNull();
    expect(parseOpenMeteo({ hourly: { time: 'x' } })).toBeNull();
  });

  it('réseau qui pend : délai borné, repli historique (null)', async () => {
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch;
    await expect(fetchForecast(hanging, 20)).resolves.toBeNull();
  });

  it('rechargement premier plan : plus de 3 h, borne exacte exclue, échec borné', () => {
    expect(shouldRefreshForecast(base, base, base + 3 * H)).toBe(false);
    expect(shouldRefreshForecast(base, base, base + 3 * H + 1)).toBe(true);
    expect(shouldRefreshForecast(base, base, base + H)).toBe(false);
    expect(shouldRefreshForecast(null, null, base)).toBe(true);
    expect(shouldRefreshForecast(null, base, base + 14 * 60_000)).toBe(false);
    expect(shouldRefreshForecast(null, base, base + 15 * 60_000)).toBe(true);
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
    expect(programme.windows[0]!.reason).toContain('conditions remplies');
  });


  it('froid extérieur -10 °C : jamais de montée, mode 1 partout', () => {
    const programme = dailyProgramme(rows, forecast(-10, 60), DEFAULT_THRESHOLDS, base);
    expect(programme.windows.every((w) => w.mode === 1)).toBe(true);
    expect(programme.windows[0]!.reason).toContain('seuil de démarrage');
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
    expect(programme.windows[1]!.reason).toContain('fenêtre de 4 h écoulée');
    // Pause de 1 h, puis reprise après nouvelle vérification (rythme 4 h/1 h assumé).
    expect(programme.windows[1]!.end - programme.windows[1]!.start).toBe(H);
    expect(programme.windows[2]!.mode).toBe(2);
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
    // Fenêtres séparées par la nuit (raison différente), moyennes
    // exactes par fenêtre : moyenne pondérée globale -4 °C.
    const totalHours = programme.windows.reduce(
      (sum, w) => sum + (w.end - w.start) / H, 0);
    const weighted = programme.windows.reduce(
      (sum, w) => sum + (w.outdoorTempC ?? 0) * (w.end - w.start) / H, 0)
      / totalHours;
    expect(totalHours).toBe(24);
    expect(weighted).toBeCloseTo(-4, 10);
    expect(programme.windows.every((w) => w.outdoorRhPct === 60)).toBe(true);
  });

  it('essai plafonné à 4 h : moyennes des heures affichées seulement', () => {
    // 7/8/9/10 °C à 80 % HR : mode 2 favorable sur 24 h. Fenêtre
    // d'essai = 4 premières heures (moyenne 8,5), retour mode 1 =
    // 20 heures restantes (moyenne 8,5 aussi, motif répété), et
    // ΔHA moyen exact sur ces heures, pas sur la fenêtre d'origine.
    const programme = dailyProgramme(
      rows, varying([7, 8, 9, 10], 80), DEFAULT_THRESHOLDS, base);
    // Rythme 4 h mode 2 / 1 h pause rejoué par la règle, nuit exclue.
    // Écart prévu franc puis heures « limite » (écart sous 1,5 fois le
    // seuil) affichées à part : moyennes exactes par fenêtre.
    expect(programme.windows.length).toBeGreaterThan(3);
    expect(programme.windows[0]!.mode).toBe(2);
    expect(programme.windows[0]!.limit).toBe(false);
    expect(programme.windows[0]!.headline).toContain('Écart prévu franc');
    expect(programme.windows[0]!.headline).toContain('à confirmer au démarrage');
    expect(programme.windows.some((w) => w.limit)).toBe(true);
    const firstHours = (programme.windows[0]!.end
      - programme.windows[0]!.start) / H;
    const expectedMean = [7, 8, 9, 10].slice(0, firstHours)
      .reduce((sum, v) => sum + v, 0) / firstHours;
    expect(programme.windows[0]!.outdoorTempC).toBeCloseTo(expectedMean, 10);
    expect(programme.windows.some((w) => w.mode === 1)).toBe(true);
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

describe('profil horaire salon, nuit, verdict de démarrage', () => {
  it('défaut salon 19 °C, réglage stocké jamais écrasé', async () => {
    const { DEFAULT_THRESHOLDS: defaults, parseThresholds: parse } =
      await import('./regulation');
    expect(defaults.minSalonTempC).toBe(19);
    expect(parse(JSON.stringify({ minSalonTempC: 19 })).minSalonTempC).toBe(19);
    expect(parse(JSON.stringify({ minSalonTempC: 17 })).minSalonTempC).toBe(17);
  });

  it('profil 7 j : médiane par heure, vieux relevés et placeholders exclus', async () => {
    const { salonHourlyProfile } = await import('./regulation');
    const now = new Date(2026, 11, 15, 9).getTime();
    const records = [
      // 19 h les 3 derniers jours : salon chaud après chauffe.
      ...[1, 2, 3].map((d) => record({
        t: new Date(2026, 11, 15 - d, 19).getTime(), salonTemp: 21 + d,
      })),
      // Il y a 10 jours : hors fenêtre 7 j.
      record({ t: new Date(2026, 11, 5, 19).getTime(), salonTemp: 10 }),
      // Placeholder 20/50 : exclu des médianes.
      record({
        t: new Date(2026, 11, 14, 19).getTime(),
        salonTemp: 20, salonHumidity: 50,
        incomingTemp: 20, incomingHumidity: 50,
        probeTemp: 20, probeHumidity: 50,
      }),
    ];
    const profile = salonHourlyProfile(prepareRows(records).rows, now);
    expect(profile[19]!.count).toBe(4);
    expect(profile[19]!.tempC).toBe(23);
  });

  it('profil pondéré récent et lissé : hier compte plus, sauts adoucis', async () => {
    const { salonHourlyProfile } = await import('./regulation');
    const now = new Date(2026, 11, 15, 9).getTime();
    const records: VmiRecord[] = [];
    // 19 h : froid il y a 6-7 j, chaud hier et avant-hier.
    for (const [d, temp] of [[7, 16], [6, 16], [2, 22], [1, 22]] as const) {
      records.push(record({
        t: new Date(2026, 11, 15 - d, 19).getTime(),
        salonTemp: temp, salonHumidity: 55,
      }));
    }
    // Heures voisines connues pour le lissage.
    for (const hour of [18, 20]) {
      records.push(record({
        t: new Date(2026, 11, 14, hour).getTime(),
        salonTemp: 20, salonHumidity: 55,
      }));
      records.push(record({
        t: new Date(2026, 11, 13, hour).getTime(),
        salonTemp: 20, salonHumidity: 55,
      }));
    }
    const profile = salonHourlyProfile(prepareRows(records).rows, now);
    // Médiane simple vaudrait 19, pondérée modeste (hier ×2) 22,
    // lissée 0,25x20 + 0,5x22 + 0,25x20 = 21 pour l'affichage.
    expect(profile[19]!.tempC).toBeCloseTo(21, 10);
    // Décision d'entrée : quantile bas 31,5 % brut = 16 (deux jours
    // froids sur quatre), jamais la valeur lissée optimiste.
    expect(profile[19]!.decisionTempC).toBe(16);
  });

  it('décision = min(lissée, quantile bas) : pic lissé vers le bas', async () => {
    const { salonHourlyProfile } = await import('./regulation');
    const now = new Date(2026, 11, 15, 9).getTime();
    const records: VmiRecord[] = [];
    for (let d = 1; d <= 7; d++) {
      records.push(record({
        t: new Date(2026, 11, 15 - d, 19).getTime(),
        salonTemp: 22, salonHumidity: 55,
      }));
      for (const hour of [18, 20]) {
        records.push(record({
          t: new Date(2026, 11, 15 - d, hour).getTime(),
          salonTemp: 16, salonHumidity: 55,
        }));
      }
    }
    const profile = salonHourlyProfile(prepareRows(records).rows, now);
    // Affichage lissé 0,25x16 + 0,5x22 + 0,25x16 = 19, quantile
    // bas brut 22 : la décision prend la plus basse des deux.
    expect(profile[19]!.tempC).toBeCloseTo(19, 10);
    expect(profile[19]!.decisionTempC).toBeCloseTo(19, 10);
  });

  it('planning : médiane chaude mais quantile bas froid, pas d’entrée', () => {
    // 12 h sur 7 j : 4 jours froids anciens, 3 jours chauds.
    // Médiane prévue 22 °C, quantile bas 31,5 % à 17 °C : le
    // planning ne doit pas annoncer de fenêtre sur une médiane
    // optimiste.
    const records: VmiRecord[] = [];
    for (let d = 1; d <= 7; d++) {
      records.push(record({
        t: new Date(2026, 11, 15 - d, 12).getTime(),
        salonTemp: d >= 4 ? 17 : 22, salonHumidity: 55,
      }));
    }
    const now = new Date(2026, 11, 15, 12, 30).getTime();
    const fc: Forecast = {
      fetchedAt: now,
      hours: Array.from({ length: 30 }, (_, i) => ({
        t: new Date(2026, 11, 15, 12).getTime() + i * H,
        tempC: 10, rhPct: 70,
      })),
    };
    const programme = dailyProgramme(
      prepareRows(records).rows, fc, DEFAULT_THRESHOLDS, now);
    const noon = programme.windows.find((w) =>
      w.start <= new Date(2026, 11, 15, 12).getTime()
      && w.end > new Date(2026, 11, 15, 12).getTime());
    expect(noon!.mode).toBe(1);
    expect(noon!.salonTempC).toBeCloseTo(22, 10);
    expect(noon!.details.join(' ')).toContain('quantile bas 31,5 %');
  });

  it('créneau limite étiqueté, raison principale seule en langage simple', () => {
    // Salon prévu HR 49 % (dans le bruit sous l'entrée 50 %) :
    // fenêtre mode 1 « limite », détail chiffré conservé à part.
    const records: VmiRecord[] = [];
    for (let d = 1; d <= 7; d++) {
      records.push(record({
        t: new Date(2026, 11, 15 - d, 12).getTime(),
        salonTemp: 21, salonHumidity: 49,
      }));
    }
    records.push(record({
      t: new Date(2026, 11, 14, 11).getTime(),
      salonTemp: 21, salonHumidity: 49,
    }));
    const now = new Date(2026, 11, 15, 11, 30).getTime();
    const fc: Forecast = {
      fetchedAt: now,
      hours: Array.from({ length: 30 }, (_, i) => ({
        t: new Date(2026, 11, 15, 11).getTime() + i * H,
        tempC: 10, rhPct: 70,
      })),
    };
    const programme = dailyProgramme(
      prepareRows(records).rows, fc, DEFAULT_THRESHOLDS, now);
    const noon = programme.windows.find((w) =>
      w.start <= new Date(2026, 11, 15, 12).getTime()
      && w.end > new Date(2026, 11, 15, 12).getTime());
    expect(noon!.mode).toBe(1);
    expect(noon!.limit).toBe(true);
    expect(noon!.headline).toBe('Limite, dans le bruit : rester en mode 1.');
    expect(noon!.details.join(' ')).toContain('49');
    // HR prévues exposées pour le détail (16/12 : absentes).
    expect(noon!.salonRhPct).toBeCloseTo(49, 5);
    expect(noon!.outdoorRhPct).toBeCloseTo(70, 5);
  });

  it('salon loin sous le seuil : « attendre la chauffe », pas « limite »', () => {
    // Cas 16/12 17 h : salon prévu prudent 18,2 °C (loin des
    // 19,5 °C) mais HR 49 % proche du seuil, étiqueté à tort
    // « limite, dans le bruit ».
    const records: VmiRecord[] = [];
    for (let d = 1; d <= 7; d++) {
      records.push(record({
        t: new Date(2026, 11, 15 - d, 12).getTime(),
        salonTemp: 18.2, salonHumidity: 49,
      }));
    }
    records.push(record({
      t: new Date(2026, 11, 14, 11).getTime(),
      salonTemp: 18.2, salonHumidity: 49,
    }));
    const now = new Date(2026, 11, 15, 11, 30).getTime();
    const fc: Forecast = {
      fetchedAt: now,
      hours: Array.from({ length: 30 }, (_, i) => ({
        t: new Date(2026, 11, 15, 11).getTime() + i * H,
        tempC: 10, rhPct: 70,
      })),
    };
    const programme = dailyProgramme(
      prepareRows(records).rows, fc, DEFAULT_THRESHOLDS, now);
    const noon = programme.windows.find((w) =>
      w.start <= new Date(2026, 11, 15, 12).getTime()
      && w.end > new Date(2026, 11, 15, 12).getTime());
    expect(noon!.mode).toBe(1);
    expect(noon!.limit).toBe(false);
    expect(noon!.headline).toBe('Attendre la chauffe : rester en mode 1.');
  });

  it('nuit fusionnée 22 h-6 h, jamais étiquetée « limite » (bug 15/12)', () => {
    // HR prévue 49 % à 0 h-2 h (cas limite de bruit), 47 % le reste
    // de la nuit : la nuit, garde-fou catégorique, doit rester la
    // raison principale et fusionner en un seul créneau.
    const records: VmiRecord[] = [];
    const rhByHour: Record<number, number> = {
      22: 47, 23: 47, 0: 49, 1: 49, 2: 47, 3: 47, 4: 47, 5: 47,
    };
    for (let d = 1; d <= 7; d++) {
      for (const [hour, rh] of Object.entries(rhByHour)) {
        records.push(record({
          t: new Date(2026, 11, 15 - d, Number(hour)).getTime(),
          salonTemp: 20, salonHumidity: rh,
        }));
      }
    }
    const now = new Date(2026, 11, 15, 21, 30).getTime();
    const fc: Forecast = {
      fetchedAt: now,
      hours: Array.from({ length: 30 }, (_, i) => ({
        t: new Date(2026, 11, 15, 21).getTime() + i * H,
        tempC: 10, rhPct: 70,
      })),
    };
    const programme = dailyProgramme(
      prepareRows(records).rows, fc, DEFAULT_THRESHOLDS, now);
    const nightStart = new Date(2026, 11, 15, 22).getTime();
    const nightEnd = new Date(2026, 11, 16, 6).getTime();
    const night = programme.windows.filter((w) =>
      w.start < nightEnd && w.end > nightStart);
    expect(night).toHaveLength(1);
    expect(night[0]!.start).toBe(nightStart);
    expect(night[0]!.end).toBe(nightEnd);
    expect(night[0]!.headline).toBe('Nuit : rester en mode 1.');
    expect(night[0]!.limit).toBe(false);
  });

  it('programme : salon prévu chaud le soir, froid le matin, nuit exclue', () => {
    // 7 jours de profil : 7 h salon 17 °C, 19 h salon 22,5 °C.
    const records: VmiRecord[] = [];
    for (let d = 1; d <= 7; d++) {
      records.push(record({
        t: new Date(2026, 11, 15 - d, 7).getTime(),
        salonTemp: 17, salonHumidity: 56,
      }));
      records.push(record({
        t: new Date(2026, 11, 15 - d, 19).getTime(),
        salonTemp: 22.5, salonHumidity: 55,
      }));
      records.push(record({
        t: new Date(2026, 11, 15 - d, 23).getTime(),
        salonTemp: 22, salonHumidity: 50,
      }));
    }
    const now = new Date(2026, 11, 15, 6, 30).getTime();
    const fc: Forecast = {
      fetchedAt: now,
      hours: Array.from({ length: 30 }, (_, i) => ({
        t: new Date(2026, 11, 15, 6).getTime() + i * H, tempC: 10, rhPct: 95,
      })),
    };
    const programme = dailyProgramme(
      prepareRows(records).rows, fc, DEFAULT_THRESHOLDS, now);
    const at = (hour: number) => programme.windows.find((w) =>
      new Date(w.start).getHours() <= hour && hour < new Date(w.end).getHours()
      && new Date(w.start).getDate() === 15);
    // 7 h : salon prévu 17 °C sous le seuil 19, pas de montée.
    const morning = programme.windows.find((w) =>
      w.start <= new Date(2026, 11, 15, 7).getTime()
      && w.end > new Date(2026, 11, 15, 7).getTime());
    expect(morning!.mode).toBe(1);
    expect(morning!.reason).toContain('sous le seuil');
    // 19 h : salon prévu chaud, écart positif, fenêtre mode 2 avec
    // conditions de démarrage explicites.
    const evening = programme.windows.find((w) => w.mode === 2);
    expect(evening).toBeDefined();
    expect(new Date(evening!.start).getHours()).toBeGreaterThanOrEqual(18);
    expect(evening!.startConditions).toContain('verdict de démarrage');
    expect(at(23)?.mode ?? 1).toBe(1);
    // Aucune fenêtre de montée ne couvre 22 h-6 h.
    for (const w of programme.windows.filter((x) => x.mode > 1)) {
      for (let t = w.start; t < w.end; t += H) {
        const hour = new Date(t).getHours();
        expect(hour >= 22 || hour < 6).toBe(false);
      }
    }
  });

  it('verdict 14/12 : 18 h refusé, 20 h accepté, matin froid refusé', async () => {
    const { startVerdict } = await import('./regulation');
    const at18 = new Date(2026, 11, 14, 18, 8).getTime();
    const refused = startVerdict({
      connected: true, at: at18, salonTempC: 18, salonRhPct: 57,
      incomingTempC: 10.2, incomingRhPct: 97,
    }, DEFAULT_THRESHOLDS, at18);
    expect(refused.status).toBe('pas-encore');
    expect(refused.mode).toBe(1);
    // 18 °C Bluetooth utilisé tel quel, sans correction de
    // résolution : refusé, salon sous le seuil et écart négatif.
    expect(refused.salonTempUsedC).toBe(18);
    expect(refused.deltaHa).toBeCloseTo(-0.48, 1);
    expect(refused.reasons.join(' ')).toContain('sous le seuil');
    expect(refused.warnings.join(' ')).toContain('saturé');

    const at20 = new Date(2026, 11, 14, 20, 4).getTime();
    const accepted = startVerdict({
      connected: true, at: at20, salonTempC: 22.3, salonRhPct: 52,
      incomingTempC: 9.5, incomingRhPct: 100,
    }, DEFAULT_THRESHOLDS, at20);
    expect(accepted.status).toBe('pret');
    expect(accepted.mode).toBe(2);
    expect(accepted.deltaHa).toBeCloseTo(1.15, 1);

    const morning = new Date(2026, 11, 15, 7).getTime();
    const cold = startVerdict({
      connected: true, at: morning, salonTempC: 17, salonRhPct: 56,
      incomingTempC: 7, incomingRhPct: 80,
    }, DEFAULT_THRESHOLDS, morning);
    expect(cold.status).toBe('pas-encore');

    const night = new Date(2026, 11, 15, 23).getTime();
    const winterNight = startVerdict({
      connected: true, at: night, salonTempC: 22, salonRhPct: 50,
      incomingTempC: 7, incomingRhPct: 80, seasonCode: 1,
    }, DEFAULT_THRESHOLDS, night);
    expect(winterNight.status).toBe('pas-encore');
    expect(winterNight.reasons.join(' ')).toContain('nuit d’hiver');

    // Connecté mais mesures pas encore reçues/complètes (juste
    // transfert historique manuel en cours) :
    // indisponible, mais jamais « connecte-toi / pas de connexion »
    // alors que la bannière dit connecté (bug 15/12, build 134).
    for (const input of [
      { connected: true, at: undefined, salonTempC: null,
        salonRhPct: null, incomingTempC: null, incomingRhPct: null },
      { connected: true, at: at20, salonTempC: 22, salonRhPct: 50,
        incomingTempC: null, incomingRhPct: null },
      { connected: true, at: at20 - 60 * 60_000, salonTempC: 22,
        salonRhPct: 50, incomingTempC: 7, incomingRhPct: 80 },
    ]) {
      const waiting = startVerdict(input, DEFAULT_THRESHOLDS, at20);
      // P1 : donnée absente, incomplète ou périmée = indéterminé
      // distinct, jamais « connecte-toi » alors qu'on est connecté.
      expect(waiting.status).toBe('indetermine');
      expect(waiting.headline).toContain('Indéterminé');
      expect(waiting.headline).not.toContain('connecte-toi');
      expect(waiting.reasons.join(' '))
        .not.toContain('Pas de connexion Bluetooth');
    }

    // Déconnecté ou périmé : indisponible, jamais de verdict deviné.
    expect(startVerdict({
      connected: false, at: at20, salonTempC: 22, salonRhPct: 50,
      incomingTempC: 7, incomingRhPct: 80,
    }, DEFAULT_THRESHOLDS, at20).status).toBe('indisponible');
    expect(startVerdict({
      connected: true, at: at20 - 60 * 60_000, salonTempC: 22,
      salonRhPct: 50, incomingTempC: 7, incomingRhPct: 80,
    }, DEFAULT_THRESHOLDS, at20).status).toBe('indetermine');
  });
});

describe('température salon live sans correction (18/12/2026)', () => {
  it('sonde 20,1 °C, application et télécommande 20 °C : mesure telle quelle', async () => {
    const { startVerdict } = await import('./regulation');
    const morning = new Date(2026, 11, 18, 8, 33).getTime();
    const verdict = startVerdict({
      connected: true, at: morning, salonTempC: 20, salonRhPct: 50,
      incomingTempC: 6, incomingRhPct: 99, seasonCode: 1,
    }, DEFAULT_THRESHOLDS, morning);
    expect(verdict.salonTempUsedC).toBe(20);
    expect(verdict.status).toBe('pret');
    expect(verdict.headline).toContain('salon 20,0 °C');
    expect(verdict.headline).not.toContain('résolution 1 °C');
  });
});

describe('nuit hors hiver autorisée si douce, étiquetée', () => {
  it('programme saison 0 : fenêtre nocturne possible et étiquetée', () => {
    const records: VmiRecord[] = [];
    for (let d = 1; d <= 7; d++) {
      records.push(record({
        t: new Date(2026, 6, 15 - d, 23).getTime(), seasonCode: 0,
        salonTemp: 26, salonHumidity: 55,
      }));
    }
    records.push(record({
      t: new Date(2026, 6, 14, 22).getTime(), seasonCode: 0,
      salonTemp: 26, salonHumidity: 55,
    }));
    const now = new Date(2026, 6, 15, 21, 30).getTime();
    const fc: Forecast = {
      fetchedAt: now,
      hours: Array.from({ length: 30 }, (_, i) => ({
        t: new Date(2026, 6, 15, 21).getTime() + i * H, tempC: 19, rhPct: 60,
      })),
    };
    const programme = dailyProgramme(
      prepareRows(records).rows, fc, DEFAULT_THRESHOLDS, now);
    const nightWindow = programme.windows.find((w) => w.mode > 1
      && w.start <= new Date(2026, 6, 15, 23).getTime()
      && w.end > new Date(2026, 6, 15, 23).getTime());
    expect(nightWindow).toBeDefined();
    expect(programme.windows.some((w) => w.reason.includes('nuit d’été'))).toBe(true);
  });

  it('programme intersaison douce : fenêtre nocturne possible et étiquetée', () => {
    const records: VmiRecord[] = [];
    for (let d = 1; d <= 7; d++) {
      records.push(record({
        t: new Date(2026, 3, 15 - d, 23).getTime(), seasonCode: 2,
        salonTemp: 22, salonHumidity: 52,
      }));
    }
    records.push(record({
      t: new Date(2026, 3, 14, 22).getTime(), seasonCode: 2,
      salonTemp: 22, salonHumidity: 52,
    }));
    const now = new Date(2026, 3, 15, 21, 30).getTime();
    const fc: Forecast = {
      fetchedAt: now,
      hours: Array.from({ length: 30 }, (_, i) => ({
        t: new Date(2026, 3, 15, 21).getTime() + i * H, tempC: 15, rhPct: 70,
      })),
    };
    const programme = dailyProgramme(
      prepareRows(records).rows, fc, DEFAULT_THRESHOLDS, now);
    const nightWindow = programme.windows.find((w) => w.mode > 1
      && w.start <= new Date(2026, 3, 15, 23).getTime()
      && w.end > new Date(2026, 3, 15, 23).getTime());
    expect(nightWindow).toBeDefined();
    expect(programme.windows.some(
      (w) => w.reason.includes('nuit d’intersaison'))).toBe(true);
    // Titre cohérent : jamais « Nuit : rester en mode 1 » sur la fenêtre.
    expect(nightWindow!.headline).not.toContain('Nuit : rester');
  });

  it('verdict nuit : été/intersaison douce prêt, hiver/froid/inconnu pas encore', async () => {
    const { startVerdict } = await import('./regulation');
    const night = new Date(2026, 6, 15, 23).getTime();
    const hot = startVerdict({
      connected: true, at: night, salonTempC: 26, salonRhPct: 55,
      incomingTempC: 19, incomingRhPct: 60, seasonCode: 0,
    }, DEFAULT_THRESHOLDS, night);
    expect(hot.status).toBe('pret');
    expect(hot.reasons.join(' ')).toContain('nuit d’été (non validée)');
    // Intersaison douce, mêmes garde-fous : prêt, étiqueté.
    const mid = startVerdict({
      connected: true, at: night, salonTempC: 21, salonRhPct: 52,
      incomingTempC: 12, incomingRhPct: 70, seasonCode: 2,
    }, DEFAULT_THRESHOLDS, night);
    expect(mid.status).toBe('pret');
    expect(mid.reasons.join(' ')).toContain('nuit d’intersaison (non validée)');
    // Même nuit en hiver Saison 1 : bloquée.
    expect(startVerdict({
      connected: true, at: night, salonTempC: 21, salonRhPct: 52,
      incomingTempC: 12, incomingRhPct: 70, seasonCode: 1,
    }, DEFAULT_THRESHOLDS, night).status).toBe('pas-encore');
    // Intersaison trop froide dehors : bloquée.
    const cold = startVerdict({
      connected: true, at: night, salonTempC: 21, salonRhPct: 52,
      incomingTempC: 4, incomingRhPct: 70, seasonCode: 2,
    }, DEFAULT_THRESHOLDS, night);
    expect(cold.status).toBe('pas-encore');
    expect(cold.reasons.join(' ')).toContain('trop froide');
    // Saison inconnue : prudence.
    expect(startVerdict({
      connected: true, at: night, salonTempC: 21, salonRhPct: 52,
      incomingTempC: 12, incomingRhPct: 70,
    }, DEFAULT_THRESHOLDS, night).status).toBe('pas-encore');
  });
});

describe('bandeau garde-fou remplacé par le verdict frais', () => {
  it('cas 15/12 : verdict frais prêt, bandeau récent contradictoire masqué', async () => {
    const { startVerdict, visibleProgrammeBlockers } =
      await import('./regulation');
    const now = new Date(2026, 11, 15, 9, 26).getTime();
    const blockers = ['salon à 18,1 °C (seuil 19 °C)'];
    const ready = startVerdict({
      connected: true, at: now, salonTempC: 22.3, salonRhPct: 52,
      incomingTempC: 9.5, incomingRhPct: 100,
    }, DEFAULT_THRESHOLDS, now);
    expect(ready.status).toBe('pret');
    expect(visibleProgrammeBlockers(blockers, ready)).toEqual([]);

    // Verdict frais « pas encore » : il remplace aussi le bandeau,
    // ses raisons fraîches sont l'information qui compte.
    const notYet = startVerdict({
      connected: true, at: now, salonTempC: 18.1, salonRhPct: 56,
      incomingTempC: 8, incomingRhPct: 100,
    }, DEFAULT_THRESHOLDS, now);
    expect(notYet.status).toBe('pas-encore');
    expect(visibleProgrammeBlockers(blockers, notYet)).toEqual([]);

    // Sans verdict frais : le bandeau reste affiché.
    const unavailable = startVerdict({
      connected: false, at: now, salonTempC: 21, salonRhPct: 51,
      incomingTempC: 8, incomingRhPct: 100,
    }, DEFAULT_THRESHOLDS, now);
    expect(unavailable.status).toBe('indisponible');
    expect(visibleProgrammeBlockers(blockers, unavailable)).toEqual(blockers);
  });
});


describe('lot 2 : états périmés et seuils sûrs', () => {
  const rows = prepareRows(
    Array.from({ length: 8 }, (_, i) => record({ t: base - (7 - i) * H }))).rows;

  it('météo incomplète sur 24 h : repli historique explicite', () => {
    const short: Forecast = {
      fetchedAt: base - 12 * H,
      hours: Array.from({ length: 12 }, (_, i) => ({
        t: base + i * H, tempC: 12, rhPct: 40,
      })),
    };
    const programme = dailyProgramme(rows, short, DEFAULT_THRESHOLDS, base);
    expect(programme.source).toBe('historique');
    expect(programme.sourceReason).toContain('repli historique explicite');
    expect(programme.windows.reduce((sum, w) => sum + w.end - w.start, 0))
      .toBe(24 * H);
  });

  it('synchronisation le matin, ouverture le soir : base 6 h réutilisée, âge affiché', () => {
    // Dernier relevé il y a 12 h ; la médiane porte sur les 6 h de
    // relevés terminées à ce dernier relevé. Le relevé extrême plus
    // ancien que cette fenêtre ne doit pas entrer dans la médiane.
    const evening = prepareRows([
      record({ t: base - 19 * H, salonTemp: 10 }),
      ...Array.from({ length: 7 }, (_, i) =>
        record({ t: base - (18 - i) * H, salonTemp: 20 })),
    ]).rows;
    const programme = dailyProgramme(evening, forecast(12, 40), DEFAULT_THRESHOLDS, base);
    expect(programme.recentBasisAvailable).toBe(true);
    expect(programme.salonTempC).toBe(20);
    expect(programme.latestHistoryAgeMs).toBe(12 * H);
    expect(programme.historyAgeLabel).toContain('calculé sur des relevés d’il y a 12 h');
    expect(programme.historyAgeLabel).toContain('médiane récente sur 6 h');
  });

  it('âge maximal programme : 26 h inclus, au-delà bloqueur explicite', () => {
    const at26 = prepareRows(Array.from({ length: 7 }, (_, i) =>
      record({ t: base - (32 - i) * H, salonTemp: 20 }))).rows;
    const included = dailyProgramme(at26, forecast(12, 40), DEFAULT_THRESHOLDS, base);
    expect(included.latestHistoryAgeMs).toBe(26 * H);
    expect(included.recentBasisAvailable).toBe(true);

    const old = prepareRows(Array.from({ length: 8 }, (_, i) =>
      record({ t: base - (34 - i) * H, salonTemp: 16 }))).rows;
    const programme = dailyProgramme(old, forecast(12, 40), DEFAULT_THRESHOLDS, base);
    expect(programme.recentBasisAvailable).toBe(false);
    expect(programme.salonTempC).toBeNull();
    expect(programme.blockers.join(' ')).toContain('base salon récente');
    expect(programme.blockers.join(' ')).toContain('âge maximal 26 h');
    expect(programme.latestHistoryAgeMs).toBe(27 * H);
  });

  it('saison ancienne : nuit bloquée par prudence dans le programme', () => {
    const night = new Date(2026, 11, 14, 21).getTime();
    // Base récente saine mais sans code Saison : le dernier code
    // Saison connu reste vieux de plus de 48 h, donc inconnu.
    const oldSeason = prepareRows([
      ...Array.from({ length: 8 }, (_, i) =>
        record({
          t: base - (100 - i) * H, seasonCode: 2,
          salonTemp: 22, salonHumidity: 52,
        })),
      record({ t: night - 2 * H, seasonCode: null, salonTemp: 22, salonHumidity: 52 }),
      record({ t: night - H, seasonCode: null, salonTemp: 22, salonHumidity: 52 }),
    ]).rows;
    const fc: Forecast = {
      fetchedAt: night,
      hours: Array.from({ length: 30 }, (_, i) => ({
        t: night + i * H, tempC: 15, rhPct: 60,
      })),
    };
    const programme = dailyProgramme(oldSeason, fc, DEFAULT_THRESHOLDS, night);
    const at23 = programme.windows.find((w) =>
      w.start <= night + 2 * H && w.end > night + 2 * H);
    expect(at23?.mode).toBe(1);
    expect(at23?.reason).toContain('saison VMI inconnue');
  });

  it('brouillon seuils : vide ou hors bornes jamais validé', () => {
    const draft = thresholdsToDraft(DEFAULT_THRESHOLDS);
    expect(validateThresholdDraft(draft).thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(validateThresholdDraft({ ...draft, minSalonTempC: '' }).thresholds)
      .toBeNull();
    expect(validateThresholdDraft({ ...draft, minSalonTempC: '0' }).errors.join(' '))
      .toContain('entre 10 et 30');
    expect(thresholdsDifferFromFrozenBase(DEFAULT_THRESHOLDS)).toBe(false);
    expect(thresholdsDifferFromFrozenBase({
      ...DEFAULT_THRESHOLDS, minSalonTempC: 18.5,
    })).toBe(true);
    // Réglage stocké hors bornes : repli défaut pour cette clé.
    expect(parseThresholds(JSON.stringify({ minSalonTempC: 0 })).minSalonTempC)
      .toBe(19);
    // Régression lot 3 : appliquer dans Analyses remonte à App,
    // sinon le rapport garde les anciens seuils jusqu'au redémarrage.
    const next = { ...DEFAULT_THRESHOLDS, minSalonTempC: 18.5 };
    const seen: string[] = [];
    expect(commitThresholds(next, (v) => { seen.push(`app:${v.minSalonTempC}`); },
      (v) => { seen.push(`save:${v.minSalonTempC}`); return true; })).toBe(true);
    expect(seen).toEqual(['save:18.5', 'app:18.5']);
    // Échec de persistance : remonté, jamais avalé, App reste source
    // canonique de la session et l'interface doit le dire.
    expect(commitThresholds(next, undefined, () => false)).toBe(false);
  });

  it('verdict gaté sur valeur acceptée périmée, wording explicite', () => {
    const verdict = startVerdict({
      connected: true, at: base - 16 * 60_000, salonTempC: 22,
      salonRhPct: 52, incomingTempC: 9, incomingRhPct: 80, seasonCode: 1,
    }, DEFAULT_THRESHOLDS, base);
    expect(verdict.status).toBe('indetermine');
    expect(verdict.headline).toContain('Indéterminé');
    expect(verdict.reasons.join(' ')).toContain('valeur acceptée trop ancienne');
    expect(verdict.reasons.join(' ')).toContain('16 min');
  });
});

describe('P1 indéterminé : péremption par mesure, futur borné, base ancienne', () => {
  const now = new Date(2026, 11, 14, 20).getTime();
  const favorable = {
    connected: true, salonTempC: 22.3, salonRhPct: 52,
    incomingTempC: 9.5, incomingRhPct: 100, seasonCode: 1,
  };

  it('horodatage futur : jamais prêt, âge négatif borné à 2 min', () => {
    const future = startVerdict({ ...favorable, at: now + H }, DEFAULT_THRESHOLDS, now);
    expect(future.status).toBe('indetermine');
    expect(future.mode).toBe(1);
    expect(future.reasons.join(' ')).toContain('dans le futur');
    // Voisin sain : petit décalage d'horloge, borne incluse.
    expect(startVerdict({ ...favorable, at: now + 60_000 },
      DEFAULT_THRESHOLDS, now).status).toBe('pret');
    expect(startVerdict({ ...favorable, at: now + 2 * 60_000 },
      DEFAULT_THRESHOLDS, now).status).toBe('pret');
    expect(startVerdict({ ...favorable, at: now + 2 * 60_000 + 1 },
      DEFAULT_THRESHOLDS, now).status).toBe('indetermine');
    // Horodatage invalide : indéterminé, jamais favorable par accident.
    expect(startVerdict({ ...favorable, at: Number.NaN },
      DEFAULT_THRESHOLDS, now).status).toBe('indetermine');
  });

  it('péremption par mesure : chaque flux jugé sur son âge, âge affiché', () => {
    const staleIncoming = startVerdict({
      ...favorable, at: now, salonAt: now, incomingAt: now - 16 * 60_000,
    }, DEFAULT_THRESHOLDS, now);
    expect(staleIncoming.status).toBe('indetermine');
    expect(staleIncoming.reasons.join(' ')).toContain('air entrant');
    expect(staleIncoming.reasons.join(' ')).toContain('16 min');
    // Voisin sain : exactement 15 min, borne incluse des deux côtés.
    expect(startVerdict({
      ...favorable, at: now, salonAt: now - 15 * 60_000,
      incomingAt: now - 15 * 60_000,
    }, DEFAULT_THRESHOLDS, now).status).toBe('pret');
    const staleSalon = startVerdict({
      ...favorable, at: now, salonAt: now - 42 * 60_000, incomingAt: now,
    }, DEFAULT_THRESHOLDS, now);
    expect(staleSalon.status).toBe('indetermine');
    expect(staleSalon.reasons.join(' ')).toContain('salon');
    expect(staleSalon.reasons.join(' ')).toContain('42 min');
  });

  it('donnée invalide ou absente : indéterminé, retour manuel conseillé', () => {
    for (const input of [
      { ...favorable, at: now, salonTempC: Number.NaN },
      { ...favorable, at: now, salonRhPct: 101 },
      { ...favorable, at: now, incomingRhPct: -1 },
      { ...favorable, at: now, salonRhPct: null },
      { ...favorable, at: undefined },
    ]) {
      const v = startVerdict(input, DEFAULT_THRESHOLDS, now);
      expect(v.status).toBe('indetermine');
      expect(v.mode).toBe(1);
      expect(v.headline).toContain('Indéterminé');
      expect(v.headline).toContain('reviens manuellement en mode 1');
      expect(v.headline).not.toContain('déjà revenu');
      expect(`${v.headline} ${v.reasons.join(' ')}`).toContain('pause de 1 h');
    }
    // Voisin sain : HR salon à 100 % exactement reste une mesure valide.
    expect(startVerdict({
      ...favorable, at: now, salonTempC: 22, salonRhPct: 100,
      incomingTempC: 9, incomingRhPct: 80,
    }, DEFAULT_THRESHOLDS, now).status).toBe('pret');
    // Déconnecté : indisponible, pas indéterminé (pas de donnée en cause).
    expect(startVerdict({ ...favorable, connected: false, at: now },
      DEFAULT_THRESHOLDS, now).status).toBe('indisponible');
  });

  it('état mode 2 ancien + mesures fraîches favorables : indéterminé, pas prêt', () => {
    const v = startVerdict({
      ...favorable, at: now,
      state: { phase: 'indetermine', since: now - 26 * H },
    }, DEFAULT_THRESHOLDS, now);
    expect(v.status).toBe('indetermine');
    expect(v.mode).toBe(1);
    expect(v.decision?.category).toBe('indetermine');
    expect(v.reasons.join(' ')).toContain('26 h');
    expect(v.headline).toContain('reviens manuellement en mode 1');
  });

  it('base trop ancienne : bloqueur et aucune fenêtre mode supérieur', () => {
    const profileRows = (daysAgo: number[]) => prepareRows(
      daysAgo.flatMap((d) => [14, 15].map((hour) => record({
        t: new Date(2026, 11, 14 - d, hour).getTime(),
        salonTemp: 22, salonHumidity: 52,
        incomingTemp: 9, incomingHumidity: 80,
      })))).rows;
    // Dernier relevé il y a 3 jours : profil 7 j encore favorable,
    // mais base récente absente, le programme ne propose rien.
    const old = dailyProgramme(profileRows([3, 4, 5, 6]),
      forecast(9, 80), DEFAULT_THRESHOLDS, base);
    expect(old.recentBasisAvailable).toBe(false);
    expect(old.blockers.join(' ')).toContain('base salon récente');
    expect(old.windows.every((w) => w.mode === 1)).toBe(true);
    expect(old.windows.every((w) => w.category === 'base-ancienne')).toBe(true);
    expect(old.windows[0]!.reason).toContain('base salon récente');
    // Voisin sain : base récente présente, fenêtre mode 2 proposée.
    const fresh = dailyProgramme(profileRows([1, 2, 3, 4]),
      forecast(9, 80), DEFAULT_THRESHOLDS, base);
    expect(fresh.recentBasisAvailable).toBe(true);
    expect(fresh.windows.some((w) => w.mode >= 2)).toBe(true);
  });
});

describe('P1 symétrie déconnexion et état ancien', () => {
  it('déconnecté + état indéterminé : retour manuel conseillé quand même', () => {
    const now = new Date(2026, 11, 14, 20).getTime();
    const v = startVerdict({
      connected: false, at: now, salonTempC: 22, salonRhPct: 52,
      incomingTempC: 9, incomingRhPct: 80,
      state: { phase: 'indetermine', since: now - 26 * H },
    }, DEFAULT_THRESHOLDS, now);
    expect(v.status).toBe('indetermine');
    expect(v.headline).toContain('reviens manuellement en mode 1');
    expect(v.reasons.join(' ')).toContain('26 h');
  });
});
