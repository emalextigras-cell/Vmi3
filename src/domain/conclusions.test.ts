import { describe, expect, it } from 'vitest';
import { motorPlainConclusion, transitionsPlainConclusion } from './conclusions';
import type { MotorTrend } from './surveillance';
import type { RegulationSummary } from './regulation';

const motor = (pwm: number, rpm: number, pressure: number): MotorTrend => ({
  airflow: 121, count: 1409, days: 65,
  pwmFirst: 345, pwmLast: 346, rpmFirst: 1363, rpmLast: 1363,
  pressureFirst: 11.2, pressureLast: 11.2,
  pwmDriftPct: pwm, rpmDriftPct: rpm, pressureDriftPct: pressure,
});

describe('conclusions langage simple', () => {
  it('moteur stable : cas réel Alexis 15/12', () => {
    expect(motorPlainConclusion(motor(0.3, 0, 0)))
      .toContain('Aucune dérive significative');
    expect(motorPlainConclusion(motor(0.3, 0, 0)))
      .toContain('ne prouve pas');
  });
  it('un seul indicateur : pas de conclusion', () => {
    const one = { ...motor(0, 0, 0), rpmDriftPct: null, pressureDriftPct: null };
    expect(motorPlainConclusion(one)).toContain('Pas assez');
  });
  it('moteur qui force plus : filtre à inspecter', () => {
    expect(motorPlainConclusion(motor(10, 5, 2))).toContain('force davantage');
  });
  it('montées/descentes conditions identiques : pas de seuil visible', () => {
    const regulation = {
      modes: [], transitions: 160, event1Transitions: 0, readings: 1000,
      up: { count: 79, salonRh: 66, salonTemp: 20.2, incomingTemp: 13.9, deltaHa: 0.4 },
      down: { count: 81, salonRh: 68, salonTemp: 20.0, incomingTemp: 13.4, deltaHa: 0.3 },
    } satisfies RegulationSummary;
    expect(transitionsPlainConclusion(regulation))
      .toContain('pas de seuil visible');
  });
});
