import { describe, expect, it } from 'vitest';
import { latestConditions } from './conditions';
import { prepareRows } from './quality';
import type { VmiRecord } from './records';

function record(partial: Partial<VmiRecord>): VmiRecord {
  return {
    t: Date.UTC(2026, 11, 13, 8), rawDate: '13/12/2026 08:00:00', reconstructed: false,
    event: 0, mode: 1, consRes: 4, consHydroR: 0, consTmax: 25, seasonCode: 1, systemStateCode: 4, failureCode: 0, speedCode: 3, airflow: 121, rpm: 1592, pwm: 397, volume: 337,
    durationDays: 219, filterIndexPct: 90, motorPressure: 11.3, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null, outdoorTemp: 9.2,
    probeTemp: 9.3, probeHumidity: 100, incomingTemp: 9.2, incomingHumidity: 100,
    salonTemp: 18.4, salonHumidity: 53, source: 'ble', ...partial,
  };
}

const offline = {
  connected: false, at: undefined,
  roomTemp: null, roomRh: null, incomingTemp: null, incomingRh: null,
};

describe('conditions Accueil', () => {
  it('dernier relevé historique : intérieur, entrant et différences', () => {
    const { rows } = prepareRows([record({})]);
    const c = latestConditions(rows, offline)!;
    expect(c.source).toBe('history');
    expect(c.indoor.temp).toBeCloseTo(18.4);
    expect(c.indoor.rh).toBe(53);
    expect(c.indoor.ha).toBeGreaterThan(0);
    expect(c.incoming.temp).toBeCloseTo(9.2);
    expect(c.incoming.rh).toBe(100);
    expect(c.incoming.ha).toBeGreaterThan(0);
    expect(c.deltaTemp).toBeCloseTo(9.2);
    expect(c.deltaRh).toBe(-47);
    expect(c.deltaHa).toBeCloseTo(c.indoor.ha! - c.incoming.ha!);
  });

  it('placeholder final écarté, relevé valide précédent retenu', () => {
    const { rows } = prepareRows([
      record({}),
      record({
        t: Date.UTC(2026, 11, 13, 9),
        salonTemp: 20, salonHumidity: 50,
        probeTemp: 20, probeHumidity: 50,
        incomingTemp: 20, incomingHumidity: 50,
      }),
    ]);
    const c = latestConditions(rows, offline)!;
    expect(c.at).toBe(Date.UTC(2026, 11, 13, 8));
    expect(c.indoor.temp).toBeCloseTo(18.4);
  });

  it('connecté : valeurs live prioritaires sur l’historique', () => {
    const { rows } = prepareRows([record({})]);
    const c = latestConditions(rows, {
      connected: true, at: 123_456,
      roomTemp: 21, roomRh: 45, incomingTemp: 5, incomingRh: 90,
    })!;
    expect(c.source).toBe('live');
    expect(c.at).toBe(123_456);
    expect(c.deltaTemp).toBe(16);
    expect(c.deltaHa!).toBeGreaterThan(0); // entrant plus sec
  });

  it('déconnecté : dernière session plus récente que l’historique retenue', () => {
    const { rows } = prepareRows([record({})]);
    const c = latestConditions(rows, {
      connected: false, at: Date.UTC(2026, 11, 13, 10),
      roomTemp: 21, roomRh: 45, incomingTemp: 5, incomingRh: 90,
    })!;
    expect(c.source).toBe('session');
    expect(c.at).toBe(Date.UTC(2026, 11, 13, 10));
    expect(c.indoor.temp).toBe(21);
  });

  it('déconnecté : session plus ancienne que l’historique écartée', () => {
    const { rows } = prepareRows([record({})]);
    const c = latestConditions(rows, {
      connected: false, at: Date.UTC(2026, 11, 13, 7),
      roomTemp: 21, roomRh: 45, incomingTemp: 5, incomingRh: 90,
    })!;
    expect(c.source).toBe('history');
    expect(c.indoor.temp).toBeCloseTo(18.4);
  });

  it('aucune donnée : null', () => {
    expect(latestConditions([], offline)).toBeNull();
  });
});
