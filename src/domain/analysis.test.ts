import { describe, expect, it } from 'vitest';
import type { VmiRecord } from './records';
import { prepareRows } from './quality';
import {
  analyzePeriods, dailyMedians, dryingHours, hourlyProfile, summarizeByMode,
  weeklyDiagnostic,
} from './analysis';

function record(partial: Partial<VmiRecord>): VmiRecord {
  return {
    t: new Date(2026, 11, 1, 0).getTime(), rawDate: '01/12/2026 00:00:00', reconstructed: false,
    event: 0, mode: 1, consRes: 4, consHydroR: 0, consTmax: 25, seasonCode: 1,
    systemStateCode: 4, failureCode: 0, speedCode: 3, airflow: 121, rpm: 1592, pwm: 397,
    volume: 337, durationDays: 219, filterIndexPct: 90, motorPressure: 11.3, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null, outdoorTemp: 7,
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
    for (const slot of hourlyProfile(rows)) {
      expect(slot.salonRh).toBe(65);
      expect(slot.salonTemp).not.toBeNull();
    }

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
    expect(weekly.previousWindow).toEqual(
      { fromDay: '2026-12-01', toDay: '2026-12-07' });
    expect(weekly.currentWindow).toEqual(
      { fromDay: '2026-12-08', toDay: '2026-12-14' });
    expect(weekly.statement).toContain('2026-12-01 → 2026-12-07');
    expect(weekly.statement).toContain('2026-12-08 → 2026-12-14');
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

describe('heures favorables à l’assèchement (dryingHours)', () => {
  /** 7 jours horaires : entrant sec l'après-midi/soir, humide la nuit. */
  function weekRecords(): VmiRecord[] {
    const out: VmiRecord[] = [];
    for (let d = 1; d <= 7; d++) {
      for (let h = 0; h < 24; h++) {
        const t = new Date(2026, 11, d, h).getTime();
        // Salon 19 °C / 65 % (HA ≈ 10,6). Après-midi : entrant 2 °C/70 %
        // (HA ≈ 3,9, ΔHA ≈ +6,7) ; nuit : entrant 18 °C/90 % (HA ≈ 13,9,
        // ΔHA ≈ −3,3) ; reste : entrant 8 °C/80 % (ΔHA ≈ +3,9).
        const incoming = h >= 14 && h < 19
          ? { incomingTemp: 2, incomingHumidity: 70 }
          : h >= 2 && h < 7
            ? { incomingTemp: 18, incomingHumidity: 90 }
            : { incomingTemp: 8, incomingHumidity: 80 };
        out.push(record({ t, ...incoming }));
      }
    }
    return out;
  }

  it('fenêtre la plus favorable l’après-midi, la moins favorable la nuit', () => {
    const result = dryingHours(prepareRows(weekRecords()).rows);
    expect(result.usableReadings).toBe(168);
    expect(result.days).toBe(7);
    expect(result.best).not.toBeNull();
    expect(result.best!.startHour).toBeGreaterThanOrEqual(14);
    expect(result.best!.startHour).toBeLessThan(19);
    expect(result.best!.meanDeltaHa).toBeGreaterThan(5);
    expect(result.worst).not.toBeNull();
    expect(result.worst!.startHour).toBeGreaterThanOrEqual(2);
    expect(result.worst!.startHour).toBeLessThan(7);
    expect(result.worst!.meanDeltaHa).toBeLessThan(-1);
    expect(result.hours[16]!.level).toBe('favorable');
    expect(result.hours[4]!.level).toBe('humidifying');
  });

  it('placeholders exclus : une heure 100 % placeholder est insuffisante', () => {
    const records = weekRecords().map((r) =>
      new Date(r.t).getHours() === 16 ? placeholder(r.t) : r);
    const result = dryingHours(prepareRows(records).rows);
    expect(result.hours[16]!.count).toBe(0);
    expect(result.hours[16]!.deltaHa).toBeNull();
    expect(result.hours[16]!.level).toBe('insufficient');
    // Aucune fenêtre retenue ne traverse l'heure sans données valides.
    expect(result.best).not.toBeNull();
    const inWindow = (w: { startHour: number }, hour: number): boolean =>
      [0, 1, 2, 3].some((i) => (w.startHour + i) % 24 === hour);
    expect(inWindow(result.best!, 16)).toBe(false);
  });

  it('trop peu de relevés par heure : pas de fenêtre, pas de classement', () => {
    const records = [0, 6, 12, 18].map((h) =>
      record({ t: new Date(2026, 11, 1, h).getTime() }));
    const result = dryingHours(prepareRows(records).rows);
    expect(result.best).toBeNull();
    expect(result.worst).toBeNull();
    expect(result.hours.every((h) => h.level === 'insufficient')).toBe(true);
  });

  it('fenêtre circulaire de nuit retenue (22 h → 2 h)', () => {
    const out: VmiRecord[] = [];
    for (let d = 1; d <= 5; d++) {
      for (let h = 0; h < 24; h++) {
        const dry = h >= 22 || h < 2;
        out.push(record({
          t: new Date(2026, 11, d, h).getTime(),
          ...(dry
            ? { incomingTemp: 2, incomingHumidity: 70 }
            : { incomingTemp: 18, incomingHumidity: 90 }),
        }));
      }
    }
    const result = dryingHours(prepareRows(out).rows);
    expect(result.best!.startHour).toBe(22);
    expect(result.best!.endHour).toBe(2);
  });
});

describe('export diagnostic v2 : verdict partagé et pondération durée', () => {
  it('recette synthétique environ 58/4/38 : drying, marge selon p50 pondéré', () => {
    const base = new Date(2026, 11, 1, 0).getTime();
    const dry = { salonTemp: 20, salonHumidity: 50, incomingTemp: 8, incomingHumidity: 80 };
    const neutral = { salonTemp: 20, salonHumidity: 50, incomingTemp: 15, incomingHumidity: 65 };
    const humid = { salonTemp: 20, salonHumidity: 50, incomingTemp: 18, incomingHumidity: 90 };
    const records: VmiRecord[] = [];
    for (let h = 0; h <= 100; h++) {
      const kind = h < 58 ? dry : h < 62 ? humid : neutral;
      records.push(record({ t: base + h * 3_600_000, ...kind }));
    }
    const period = analyzePeriods(prepareRows(records).rows);
    expect(period.verdictCode).toBe('drying');
    expect(period.dryingShare!).toBeGreaterThan(0.5);
    expect(period.humidifyingShare!).toBeLessThan(0.1);
    expect(period.dryingShare! + period.humidifyingShare! + period.neutralShare!)
      .toBeCloseTo(1, 6);
    expect(period.medianDeltaHa).toBe(period.deltaHa.p50);
    expect(period.marginWeak).toBe(Math.abs(period.deltaHa.p50!) < 1.5);
    expect(period.verdict).toContain('franchement plus sec');
    expect(period.verdict).toContain('pas l’état d’humidité de la maison');
    expect(period.byTimeBand.reduce((sum, b) => sum + b.hours, 0))
      .toBeCloseTo(period.observedMs / 3_600_000, 6);
    expect(period.byMode[0]).toMatchObject({ mode: 1, records: 101 });
    expect(period.byMode[0]!.paliers[0]!.palier).toBe(3);
  });

  it('cas mixed et indicative si lacunes > 20 %', () => {
    const base = new Date(2026, 11, 1, 0).getTime();
    const dry = { salonTemp: 20, salonHumidity: 50, incomingTemp: 8, incomingHumidity: 80 };
    const humid = { salonTemp: 20, salonHumidity: 50, incomingTemp: 18, incomingHumidity: 90 };
    const records: VmiRecord[] = [];
    for (let h = 0; h <= 30; h++) records.push(record({ t: base + h * 3_600_000, ...dry }));
    for (let h = 60; h <= 90; h++) records.push(record({ t: base + h * 3_600_000, ...humid }));
    const period = analyzePeriods(prepareRows(records).rows);
    expect(period.verdictCode).toBe('mixed');
    expect(period.gapShare!).toBeGreaterThan(0.2);
    expect(period.indicative).toBe(true);
    expect(period.verdict).toContain('indicatif');
  });
});
