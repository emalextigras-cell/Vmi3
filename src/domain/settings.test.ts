import { describe, expect, it } from 'vitest';
import { recordFromLine, type VmiRecord } from './records';
import { latestSettings, type LiveStateInput } from './settings';

function record(partial: Partial<VmiRecord>): VmiRecord {
  return {
    t: Date.UTC(2026, 11, 13, 8), rawDate: '13/12/2026 08:12:23', reconstructed: false,
    event: 35, mode: 1, consRes: 4, consHydroR: 0, consTmax: 25,
    seasonCode: 1, systemStateCode: 4, failureCode: 0,
    speedCode: 3, airflow: 121, rpm: 1592, pwm: 397, volume: 337,
    durationDays: 219, filterIndexPct: 90, motorPressure: 11.3, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null, outdoorTemp: 9.2,
    probeTemp: 9.3, probeHumidity: 100, incomingTemp: 9.2, incomingHumidity: 100,
    salonTemp: 18.4, salonHumidity: 53, source: 'ble', ...partial,
  };
}

const liveState: LiveStateInput = {
  airflowM3h: 121, airChangesPerHour: 0.36, rawSpeed: 3, volume: 337,
  filter: 42, days: 219, boost: false, surventilation: true, holiday: false,
  fixedAirflow: false, summerLimit: 25,
  preheatOn: true, preheatSetpoint: 12,
};

describe('réglages / état VMI Accueil', () => {
  it('historique : mode, consignes brutes, filtre %, pression, régime, PWM', () => {
    const s = latestSettings([record({})],
      { connected: false, at: undefined, state: undefined })!;
    expect(s.source).toBe('history');
    expect(s.modeCode).toBe(1);
    expect(s.speedCode).toBe(3);
    expect(s.airflowM3h).toBe(121);
    expect(s.airChangesPerHour).toBeCloseTo(121 / 337);
    expect(s.consRes).toBe(4);
    expect(s.consHydroR).toBe(0);
    expect(s.summerLimitC).toBe(25);
    expect(s.seasonCode).toBe(1);
    expect(s.systemStateCode).toBe(4);
    expect(s.failureCode).toBe(0);
    expect(s.filterIndexPct).toBe(90);
    expect(s.motorPressure).toBeCloseTo(11.3);
    expect(s.rpm).toBe(1592);
    expect(s.pwmPerMille).toBe(397);
    // Champs live-only absents de l'historique : null, pas inventés.
    expect(s.boost).toBeNull();
    expect(s.preheatOn).toBeNull();
    expect(s.filterDays).toBeNull();
  });

  it('connecté : trame d’état live prioritaire, champs historiques null', () => {
    const s = latestSettings([record({})],
      { connected: true, at: 999, state: liveState })!;
    expect(s.source).toBe('live');
    expect(s.at).toBe(999);
    expect(s.boost).toBe(false);
    expect(s.surventilation).toBe(true);
    expect(s.preheatOn).toBe(true);
    expect(s.preheatSetpointC).toBe(12);
    expect(s.filterDays).toBe(42);
    expect(s.modeCode).toBeNull();
    expect(s.filterIndexPct).toBeNull();
    expect(s.rpm).toBeNull();
  });

  it('live : vacances oui/non sans jours, limite été conservée', () => {
    const s = latestSettings([], {
      connected: true, at: 1000, state: { ...liveState, holiday: true },
    })!;
    expect(s.holiday).toBe(true);
    expect(s.summerLimitC).toBe(25);
    expect(s).not.toHaveProperty('vacationDays');
  });

  it('déconnecté : dernière session plus récente que l’historique retenue', () => {
    const s = latestSettings([record({})], {
      connected: false, at: Date.UTC(2026, 11, 13, 10), state: liveState,
    })!;
    expect(s.source).toBe('session');
    expect(s.boost).toBe(false);
    expect(s.filterDays).toBe(42);
  });

  it('déconnecté : session plus ancienne que l’historique écartée', () => {
    const s = latestSettings([record({})], {
      connected: false, at: Date.UTC(2026, 11, 13, 7), state: liveState,
    })!;
    expect(s.source).toBe('history');
    expect(s.filterIndexPct).toBe(90);
  });

  it('dernier relevé sans état écarté, précédent retenu ; aucune donnée : null', () => {
    const empty = record({
      t: Date.UTC(2026, 11, 13, 9), mode: null, speedCode: null, airflow: null,
      consTmax: null, filterIndexPct: null, rpm: null, motorPressure: null, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null,
    });
    const s = latestSettings([record({}), empty],
      { connected: false, at: undefined, state: undefined })!;
    expect(s.at).toBe(Date.UTC(2026, 11, 13, 8));
    expect(latestSettings([], { connected: false, at: undefined, state: undefined }))
      .toBeNull();
    expect(latestSettings([empty], { connected: true, at: 1, state: undefined }))
      .toBeNull();
  });

  it('parsing historique : colonnes consignes/état lues aux bons indices', () => {
    const cells = new Array<string>(122).fill('');
    cells[0] = '13/12/2026 08:12:23';
    cells[2] = '337'; cells[3] = '1'; cells[4] = '04'; cells[5] = '00';
    cells[7] = '25'; cells[12] = '01'; cells[13] = '04'; cells[14] = '00';
    cells[23] = '121';
    const parsed = recordFromLine(cells.join(';'))!;
    expect(parsed.consRes).toBe(4);
    expect(parsed.consHydroR).toBe(0);
    expect(parsed.consTmax).toBe(25);
    expect(parsed.seasonCode).toBe(1);
    expect(parsed.systemStateCode).toBe(4);
    expect(parsed.failureCode).toBe(0);
  });
});
