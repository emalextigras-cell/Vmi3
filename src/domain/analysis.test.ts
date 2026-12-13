import { describe, expect, it } from 'vitest';
import type { VmiRecord } from './records';
import { prepareRows } from './quality';
import {
  analyzePeriods, dailyMedians, hourlyProfile, summarizeByMode, weeklyDiagnostic,
} from './analysis';

function record(partial: Partial<VmiRecord>): VmiRecord {
  return {
    t: new Date(2026, 11, 1, 0).getTime(), rawDate: '01/12/2026 00:00:00', reconstructed: false,
    event: 0, mode: 1, consRes: 4, consHydroR: 0, consTmax: 25, seasonCode: 1,
    systemStateCode: 4, failureCode: 0, speedCode: 3, airflow: 121, rpm: 1592, pwm: 397,
    volume: 337, durationDays: 219, filterIndexPct: 90, motorPressure: 11.3, outdoorTemp: 7,
    probeTemp: 9, probeHumidity: 75, incomingTemp: 8, incomingHumidity: 80,
    salonTemp: 19, salonHumidity: 65, source: 'ble', ...partial,
  };
}

/** Placeholder complet : les trois sondes à 20 °C / 50 % (cf. quality.ts). */
function placeholder(t: number): VmiRecord {
  return record({
    t, salonTemp: 20, salonHumidity: 50, probeTemp: 20, probeHumidity: 50,
    incomingTemp: 20, incomingHumidity: 50,
  });
}

describe('audit : médianes T/HR hors placeholders (usableValue)', () => {
  it('168 relevés horaires : 80 réels à 65 % HR, 88 placeholders → médiane 65, pas 50', () => {
    const base = new Date(2026, 11, 1, 0).getTime();
    const records: VmiRecord[] = [];
    for (let h = 0; h < 168; h++) {
      const t = base + h * 3_600_000;
      records.push(h < 80 ? record({ t }) : placeholder(t));
    }
    const { rows, quality } = prepareRows(records);
    expect(quality.placeholders).toBe(88);

    const period = analyzePeriods(rows);
    expect(period.medianSalonRh).toBe(65);
    expect(period.medianSalonTemp).toBe(19);
    expect(period.medianIncomingTemp).toBe(8);

    // Jour mixte (8 réels + 16 placeholders) : 65 ; jour 100 % placeholder : null.
    const daily = dailyMedians(rows);
    expect(daily.find((d) => d.day === '2026-12-04')!.salonRh).toBe(65);
    expect(daily.find((d) => d.day === '2026-12-05')!.salonRh).toBeNull();
    expect(daily.find((d) => d.day === '2026-12-05')!.salonTemp).toBeNull();

    // Chaque heure a des réels et des placeholders : jamais 50.
    for (const slot of hourlyProfile(rows)) expect(slot.salonRh).toBe(65);

    expect(summarizeByMode(rows)[0]!.medianSalonRh).toBe(65);
  });

  it('pic isolé et HR implausible exclus de la médiane salon', () => {
    const base = new Date(2026, 11, 1, 0).getTime();
    const mk = (minutes: number, salonHumidity: number): VmiRecord =>
      record({ t: base + minutes * 60_000, salonHumidity });
    // 95 % = pic isolé (voisins 40/42 stables, ≤ 30 min) ; 150 % = implausible.
    const { rows } = prepareRows([mk(0, 40), mk(10, 95), mk(20, 42), mk(30, 44), mk(90, 150)]);
    expect(analyzePeriods(rows).medianSalonRh).toBe(42);
  });
});

describe('audit : tendance hebdomadaire en fenêtres calendaires', () => {
  /** `days` jours consécutifs dès le 1er du mois, 4 relevés/jour. */
  function week(month: number, days: number, incoming: Partial<VmiRecord>): VmiRecord[] {
    const out: VmiRecord[] = [];
    for (let d = 1; d <= days; d++) {
      for (const h of [0, 6, 12, 18]) {
        out.push(record({ t: new Date(2026, month, d, h).getTime(), ...incoming }));
      }
    }
    return out;
  }
  const humid = { salonHumidity: 55, incomingTemp: 18, incomingHumidity: 90 };
  const dry = { salonHumidity: 55, incomingTemp: 2, incomingHumidity: 70 };

  it('7 jours début septembre + 7 jours début décembre : pas de comparaison', () => {
    const { rows } = prepareRows([...week(8, 7, humid), ...week(11, 7, dry)]);
    const weekly = weeklyDiagnostic(rows);
    expect(weekly.current).toHaveLength(7);
    expect(weekly.current[0]!.day).toBe('2026-12-01');
    expect(weekly.previous).toHaveLength(0);
    expect(weekly.deltaHaChange).toBeNull();
    expect(weekly.statement).toContain('Pas assez de jours exploitables');
  });

  it('14 jours consécutifs : comparaison des deux fenêtres calendaires', () => {
    const records = [
      ...week(11, 7, humid),
      ...week(11, 14, dry).filter((r) => new Date(r.t).getDate() > 7),
    ];
    const weekly = weeklyDiagnostic(prepareRows(records).rows);
    expect(weekly.previous).toHaveLength(7);
    expect(weekly.current).toHaveLength(7);
    expect(weekly.current[0]!.day).toBe('2026-12-08');
    expect(weekly.deltaHaChange).not.toBeNull();
    expect(weekly.deltaHaChange!).toBeGreaterThan(0.8);
    expect(weekly.statement).toContain('en hausse');
  });

  it('fenêtre précédente trop pauvre (< 3 jours exploitables) : insuffisance chiffrée', () => {
    const records = [
      // 1er–5 déc. : 1 relevé/jour (jour non exploitable) ; 6–7 déc. complets.
      ...[1, 2, 3, 4, 5].map((d) => record({ t: new Date(2026, 11, d, 12).getTime(), ...humid })),
      ...week(11, 7, humid).filter((r) => new Date(r.t).getDate() >= 6),
      ...week(11, 14, dry).filter((r) => new Date(r.t).getDate() > 7),
    ];
    const weekly = weeklyDiagnostic(prepareRows(records).rows);
    expect(weekly.current).toHaveLength(7);
    expect(weekly.previous).toHaveLength(2);
    expect(weekly.deltaHaChange).toBeNull();
    expect(weekly.statement).toContain('Pas assez de jours exploitables');
    expect(weekly.statement).toContain('7 jours précédents : 2 j');
  });
});
