import { describe, expect, it } from 'vitest';
import { resolveProbes } from './live';
import { prepareRows } from './quality';
import type { VmiRecord } from './records';
import { codeAlerts, motorTrend } from './surveillance';

const H = 3_600_000;
function record(t: number, patch: Partial<VmiRecord> = {}): VmiRecord {
  return {
    t, rawDate: '', reconstructed: false, event: 0, mode: 1, consRes: 4,
    consHydroR: 0, consTmax: 25, seasonCode: 1, systemStateCode: 4,
    failureCode: 0, speedCode: 3, airflow: 121, rpm: 1360, pwm: 345,
    volume: 337, durationDays: 200, filterIndexPct: 90, motorPressure: 11.2,
    filterDays: 186, consDp: 112, preheatDutyPct: 0, bypassPosition: 0, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null,
    outdoorTemp: 5, probeTemp: 6, probeHumidity: 90,
    incomingTemp: 5, incomingHumidity: 95,
    salonTemp: 20.5, salonHumidity: 48, source: 'ble', ...patch,
  };
}
const series = (n: number, patch: (i: number) => Partial<VmiRecord> = () => ({})) =>
  Array.from({ length: n }, (_, i) => record(i * H, patch(i)));

describe('codeAlerts', () => {
  it('Panne non nul au dernier relevé : alerte même sans référence', () => {
    const alerts = codeAlerts([record(0, { failureCode: 7 })]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ field: 'failureCode', current: 7, severity: 'failure' });
  });

  it('code habituel qui change : alerte avec date du premier écart', () => {
    const alerts = codeAlerts(series(60, (i) => (i >= 58 ? { seasonCode: 2 } : {})));
    const season = alerts.find((a) => a.field === 'seasonCode');
    expect(season).toMatchObject({ usual: 1, current: 2, since: 58 * H });
  });

  it('pas de fausse alerte : données insuffisantes ou retour à la normale', () => {
    expect(codeAlerts(series(10, (i) => (i === 9 ? { seasonCode: 2 } : {})))).toEqual([]);
    expect(codeAlerts(series(60, (i) => (i === 30 ? { seasonCode: 2 } : {})))).toEqual([]);
    expect(codeAlerts(series(60))).toEqual([]);
  });

  it('Event variable sans valeur habituelle établie : pas d’alerte', () => {
    const alerts = codeAlerts(series(60, (i) => ({ event: i % 3 })));
    expect(alerts.find((a) => a.field === 'event')).toBeUndefined();
  });
});

describe('motorTrend', () => {
  it('dérive PWM à débit constant, autres débits et placeholders exclus', () => {
    const rows = prepareRows([
      ...series(40, (i) => ({ pwm: i < 20 ? 340 : 374, rpm: i < 20 ? 1350 : 1400 })),
      record(100 * H, { airflow: 151, pwm: 999 }),
      record(101 * H, {
        salonTemp: 20, salonHumidity: 50, probeTemp: 20, probeHumidity: 50, pwm: 999,
      }),
    ]).rows;
    const trend = motorTrend(rows);
    expect(trend).toMatchObject({ airflow: 121, count: 40, pwmFirst: 340, pwmLast: 374 });
    expect(trend!.pwmDriftPct).toBeCloseTo(10, 5);
  });

  it('trop peu de relevés : null', () => {
    expect(motorTrend(prepareRows(series(10)).rows)).toBeNull();
  });
});

describe('resolveProbes (localisation sondes live)', () => {
  it('localisations 0/1 : mesures branchées par localisation, permutation corrigée', () => {
    const r = resolveProbes([
      { location: 1, temperature: 5, humidity: 95 },
      { location: 0, temperature: 8, humidity: 80 },
    ]);
    expect(r.first.reading?.temperature).toBe(8);
    expect(r.second.reading?.temperature).toBe(5);
  });

  it('emplacement vide 0x08 : aucune mesure inventée', () => {
    const r = resolveProbes([
      { location: 0, temperature: 8, humidity: 80 },
      { location: 0x08, temperature: 0, humidity: 0 },
    ]);
    expect(r.first.reading?.temperature).toBe(8);
    expect(r.second.reading).toBeNull();
    expect(r.second.status).toBe('empty');
  });

  it('localisation inconnue : mesure non publiée', () => {
    const r = resolveProbes([
      { location: 0, temperature: 8, humidity: 80 },
      { location: 5, temperature: 5, humidity: 95 },
    ]);
    expect(r.second.reading).toBeNull();
    expect(r.second.status).toBe('unknown-location');
    expect(r.second.seenLocation).toBe(5);
  });
});
