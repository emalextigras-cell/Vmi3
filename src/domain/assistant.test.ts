import { describe, expect, it } from 'vitest';
import type { PeriodAnalysis, WeeklyDiagnostic } from './analysis';
import { buildAssistantSummary, type AssistantInput } from './assistant';
import type { QualityReport } from './quality';
import type { VmiRecord } from './records';

const NOW = new Date(2026, 11, 13, 18, 0, 0).getTime();
const HOUR = 3_600_000;

function period(partial: Partial<PeriodAnalysis> = {}): PeriodAnalysis {
  return {
    dryingMs: 80 * HOUR, humidifyingMs: 5 * HOUR, neutralMs: 15 * HOUR,
    gapMs: 0, observedMs: 100 * HOUR,
    medianDeltaHa: 2.4, medianSalonRh: 52, medianSalonTemp: 19,
    medianIncomingTemp: 8, medianDewOut: 2,
    pairs: 200, days: 10, coverage: 'élevée',
    verdict: 'L’air entrant est franchement plus sec que le salon 80 % du temps couvert (médiane pondérée +2,4 g/m³). Cela décrit l’air apporté, pas l’état d’humidité de la maison.',
    verdictCode: 'drying', dryingShare: 0.8, humidifyingShare: 0.1,
    neutralShare: 0.1, gapShare: 0, marginWeak: false, indicative: false,
    deltaHa: { p10: 1.2, p25: 1.8, p50: 2.4, p75: 3, p90: 3.6 },
    salonRh: { p10: 45, p50: 52, p90: 60, shareAbove50: 0.6, shareAbove65: 0.05 },
    incomingRh: { shareAbove95: 0.2 }, byTimeBand: [], byMode: [],
    ...partial,
  };
}

function quality(partial: Partial<QualityReport> = {}): QualityReport {
  return {
    total: 220, usablePairs: 200, placeholders: 0, spikes: 1, implausible: 0,
    coverage: {}, ...partial,
  };
}

function weekly(partial: Partial<WeeklyDiagnostic> = {}): WeeklyDiagnostic {
  return {
    current: [], previous: [], currentWindow: null, previousWindow: null,
    deltaHaChange: 0.2,
    statement: 'ΔHA médian stable d’une semaine à l’autre (écart < 0,8 g/m³, de l’ordre de l’incertitude des sondes).',
    ...partial,
  };
}

function input(partial: Partial<AssistantInput> = {}): AssistantInput {
  return {
    period: period(), quality: quality(), weekly: weekly(),
    latestAt: NOW - 2 * HOUR, recentSalonRh: 50, filterIndexPct: null,
    now: NOW, ...partial,
  };
}

function record(partial: Partial<VmiRecord>): VmiRecord {
  return {
    t: NOW - HOUR, rawDate: '13/12/2026 17:00:00', reconstructed: false,
    event: 0, mode: 1, consRes: null, consHydroR: null, consTmax: null, seasonCode: null, systemStateCode: null, failureCode: null, speedCode: 3, airflow: 120, rpm: 1500, pwm: 400,
    volume: null, durationDays: 219, filterIndexPct: 42, motorPressure: 11, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null,
    outdoorTemp: 8, probeTemp: 9, probeHumidity: 80,
    incomingTemp: 8, incomingHumidity: 85,
    salonTemp: 19, salonHumidity: 51, source: 'ble', ...partial,
  };
}

describe('assistant / accueil décisionnel', () => {
  it('régime asséchant sain : ok, confiance élevée, constats chiffrés', () => {
    const summary = buildAssistantSummary(input());
    expect(summary.state).toBe('ok');
    expect(summary.confidence).toBe('élevée');
    expect(summary.headline).toContain('asséchant');
    const regime = summary.findings.find((f) => f.title.includes('asséchant'));
    expect(regime?.level).toBe('ok');
    expect(regime?.detail).toContain('80 %');
    expect(regime?.detail).toContain('+2,40 g/m³');
    const rh = summary.findings.find((f) => f.title.includes('repère usuel'));
    expect(rh?.detail).toContain('52 %');
    expect(rh?.detail).toContain('heuristique 40–60 %');
    expect(summary.watch.length).toBeGreaterThan(0);
    expect(summary.method).toContain('heuristiques');
  });

  it('données insuffisantes : état insufficient, confiance faible', () => {
    const summary = buildAssistantSummary(input({
      period: period({
        coverage: 'faible', pairs: 5, days: 1, medianDeltaHa: null,
        observedMs: 0, dryingMs: 0, humidifyingMs: 0, neutralMs: 0,
        verdict: 'Données insuffisantes pour conclure (couverture faible).',
      }),
      quality: quality({ total: 6, usablePairs: 5 }),
      latestAt: null, recentSalonRh: null,
    }));
    expect(summary.state).toBe('insufficient');
    expect(summary.confidence).toBe('faible');
    expect(summary.headline).toContain('insuffisantes');
    expect(summary.watch.join(' ')).toContain('plusieurs jours');
  });

  it('HR haute durable (période + récente) : watch, sans recommandation de réglage', () => {
    const summary = buildAssistantSummary(input({
      period: period({ medianSalonRh: 68 }),
      recentSalonRh: 66,
    }));
    expect(summary.state).toBe('watch');
    expect(summary.headline).toContain('durablement élevée');
    const rh = summary.findings.find((f) => f.title.includes('durablement'));
    expect(rh?.level).toBe('watch');
    expect(rh?.detail).toContain('68 %');
    expect(rh?.detail).toContain('66 %');
    expect(summary.watch.join(' ')).toContain('apports d’humidité');
    const allText = [summary.headline, summary.method, ...summary.watch,
      ...summary.findings.map((f) => `${f.title} ${f.detail}`)].join(' ');
    expect(allText).not.toMatch(/vitesse optimale|réglez|augmentez la vitesse|baissez la vitesse/i);
  });

  it('HR haute sur la période mais récente rentrée dans le repère : pas durable', () => {
    const summary = buildAssistantSummary(input({
      period: period({ medianSalonRh: 68 }),
      recentSalonRh: 54,
    }));
    expect(summary.headline).not.toContain('durablement');
    const rh = summary.findings.find((f) => f.title.includes('repère sur la période'));
    expect(rh?.level).toBe('info');
  });

  it('couverture faible : confiance faible même si le reste semble sain', () => {
    const summary = buildAssistantSummary(input({
      period: period({ coverage: 'faible', pairs: 30, days: 1 }),
    }));
    expect(summary.confidence).toBe('faible');
    expect(summary.state).toBe('insufficient');
  });

  it('qualité dégradée et lacunes : confiance dégradée d’un cran', () => {
    const summary = buildAssistantSummary(input({
      period: period({ gapMs: 150 * HOUR }),
      quality: quality({ total: 220, usablePairs: 90 }),
    }));
    // élevée -> modérée (paires exploitables < 50 %) -> faible (lacunes > 50 %).
    expect(summary.confidence).toBe('faible');
    const qualityFinding = summary.findings.find((f) => f.title.includes('qualité'));
    expect(qualityFinding?.detail).toContain('lacunes');
  });

  it('données anciennes (> 48 h) : watch et confiance dégradée', () => {
    const summary = buildAssistantSummary(input({ latestAt: NOW - 72 * HOUR }));
    expect(summary.state).toBe('watch');
    expect(summary.confidence).toBe('modérée');
    const freshness = summary.findings.find((f) => f.title === 'Données anciennes');
    expect(freshness?.level).toBe('watch');
    expect(freshness?.detail).toContain('3,0 j');
    expect(summary.watch.join(' ')).toContain('Resynchroniser');
  });

  it('données très anciennes (> 7 j) : confiance faible', () => {
    const summary = buildAssistantSummary(input({ latestAt: NOW - 10 * 24 * HOUR }));
    expect(summary.confidence).toBe('faible');
    expect(summary.headline).toContain('anciennes');
  });

  it('dérive fraîcheur, HR récente et filtre depuis les relevés', () => {
    const records = [
      record({ t: NOW - 30 * HOUR, salonHumidity: 90, filterIndexPct: 40 }),
      record({ t: NOW - 5 * HOUR, salonHumidity: 48 }),
      record({ t: NOW - 3 * HOUR, salonHumidity: 50 }),
      record({ t: NOW - HOUR, salonHumidity: 52, filterIndexPct: 43 }),
      // Placeholder suspect dans la fenêtre : exclu de la médiane récente.
      record({
        t: NOW - 2 * HOUR, salonTemp: 20, salonHumidity: 50,
        probeTemp: 20, probeHumidity: 50, incomingTemp: 20, incomingHumidity: 50,
      }),
    ];
    const summary = buildAssistantSummary({
      period: period(), quality: quality(), weekly: weekly(), records, now: NOW,
    });
    expect(summary.state).toBe('ok');
    const rh = summary.findings.find((f) => f.title.includes('repère usuel'));
    expect(rh?.detail).toContain('récente (24 h) 50 %');
    const filter = summary.findings.find((f) => f.title.includes('filtre'));
    expect(filter?.detail).toContain('43 %');
    expect(filter?.detail).toContain('sans verdict');
  });

  it('régime humidifiant dominant : constat descriptif et point de vigilance', () => {
    const summary = buildAssistantSummary(input({
      period: period({
        dryingMs: 5 * HOUR, humidifyingMs: 80 * HOUR, neutralMs: 15 * HOUR,
        medianDeltaHa: -2.1, medianSalonRh: 58,
        verdict: 'L’air entrant est franchement plus humide que le salon 80 % du temps couvert.', verdictCode: 'humidifying',
      }),
      recentSalonRh: 59,
    }));
    const regime = summary.findings.find((f) => f.title.includes('plus humide'));
    expect(regime?.detail).toContain('humidifiant 80 %');
    expect(summary.watch.join(' ')).toContain('ne garantit pas d’assécher');
  });
});
