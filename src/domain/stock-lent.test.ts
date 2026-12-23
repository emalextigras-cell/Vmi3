import { describe, expect, it } from 'vitest';
import { majStockLent, stockLentSnapshot, TAU_STOCK_LENT_H } from './stock-lent';
import type { VmiRecord } from './records';

describe('stock lent, étape 4', () => {
  it('dt = 1 h redonne 0,95/0,05', () => {
    expect(TAU_STOCK_LENT_H).toBeCloseTo(19.5, 1);
    expect(majStockLent(8, 10, 1)).toBeCloseTo(8.1, 10);
  });
  it('dt = 0 pas de mise à jour, dt négatif refusé, dt grand converge', () => {
    expect(majStockLent(8, 10, 0)).toBe(8);
    expect(() => majStockLent(8, 10, -1)).toThrow('dt négatif');
    expect(majStockLent(8, 10, 1000)).toBeCloseTo(10, 6);
  });
});

function record(t: number, salonTemp: number, salonHumidity: number): VmiRecord {
  return {
    t, rawDate: '', reconstructed: false, event: null, mode: 1,
    consRes: null, consHydroR: null, consTmax: null, seasonCode: 1,
    systemStateCode: null, failureCode: null, speedCode: null,
    airflow: null, rpm: null, pwm: null, volume: 337, durationDays: null,
    filterIndexPct: null, filterDays: null, consDp: null, preheatDutyPct: null,
    bypassPosition: null, trmnC: null, probeManufacturerHa: null,
    incomingManufacturerHa: null, assistantAttenuation: null,
    assistantAbsent: false, softwareVersion: null, motorPressure: null,
    outdoorTemp: null, probeTemp: null, probeHumidity: null,
    incomingTemp: null, incomingHumidity: null,
    salonTemp, salonHumidity, source: 'ble',
  };
}

describe('stock lent snapshot, critère figé non branché', () => {
  const hour = 3_600_000;
  it('indisponible avant 40 h de chauffe, rien inventé', () => {
    const records = Array.from({ length: 40 }, (_, i) => record(i * hour, 20, 60));
    const snap = stockLentSnapshot(records, 39 * hour);
    expect(snap.valueGm3).toBeNull();
    expect(snap.classe).toBe('inconnu');
    expect(snap.unavailableReason).toContain('40 h');
  });

  it('absolu haut à 20 °C 60 % après chauffe, relatif pas encore', () => {
    const records = Array.from({ length: 41 }, (_, i) => record(i * hour, 20, 60));
    const snap = stockLentSnapshot(records, 40 * hour);
    expect(snap.valueGm3).toBeCloseTo(10.35, 1);
    expect(snap.classe).toBe('haut');
    expect(snap.quantile25Gm3).toBeNull();
    expect(snap.relativeClasse).toBe('inconnu');
  });

  it('relatif après 7 jours plus 40 h, trous comptés', () => {
    const total = 7 * 24 + 41;
    const records = Array.from({ length: total }, (_, i) =>
      record(i * hour, 20, i < total - 24 ? 40 : 70));
    const snap = stockLentSnapshot(records, (total - 1) * hour);
    expect(snap.holesShare7d).toBe(0);
    expect(snap.quantile25Gm3).not.toBeNull();
    expect(snap.percentile).not.toBeNull();
    expect(snap.relativeClasse).toBe('haut');
    const holed = records.filter((_, i) => i === 0 || i === total - 1 || i % 3 !== 0);
    const snapHoled = stockLentSnapshot(holed, (total - 1) * hour);
    expect(snapHoled.holesShare7d!).toBeGreaterThan(0.2);
    expect(snapHoled.quantile25Gm3).toBeNull();
    expect(snapHoled.unavailableReason).toContain('trous');
  });
});
