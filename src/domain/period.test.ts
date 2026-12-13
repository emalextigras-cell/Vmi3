import { describe, expect, it } from 'vitest';
import {
  customPeriod, customPeriodFromDateInputs, dateInputValue, normalizePeriodSelection,
  PERIOD_MS, periodLabel, presetPeriod, recordsTimeRange, resolvePeriodBounds,
  selectPeriodRecords,
} from './period';

const DAY = 86_400_000;
// Ancre volontairement ancienne : les presets suivent le dernier relevé,
// jamais Date.now().
const ANCHOR = new Date(2026, 11, 13, 8, 12, 23).getTime();
const at = (offsetMs: number): { t: number } => ({ t: ANCHOR + offsetMs });

describe('période preset', () => {
  it('24h : fenêtre [dernier relevé - 24 h, dernier relevé], bornes incluses', () => {
    const records = [at(-DAY - 1), at(-DAY), at(-3_600_000), at(0)];
    expect(selectPeriodRecords(records, presetPeriod('24h')))
      .toEqual([at(-DAY), at(-3_600_000), at(0)]);
  });

  it('7j / 30j / 90j : ancrés sur le t maximal, pas sur le dernier élément', () => {
    const shuffled = [at(0), at(-40 * DAY), at(-6 * DAY), at(-100 * DAY)];
    expect(selectPeriodRecords(shuffled, presetPeriod('7j'))).toEqual([at(0), at(-6 * DAY)]);
    expect(selectPeriodRecords(shuffled, presetPeriod('30j'))).toEqual([at(0), at(-6 * DAY)]);
    expect(selectPeriodRecords(shuffled, presetPeriod('90j')))
      .toEqual([at(0), at(-40 * DAY), at(-6 * DAY)]);
  });

  it('tout : tout est rendu, copie sans mutation de l’entrée', () => {
    const records = [at(-365 * DAY), at(0)];
    const selected = selectPeriodRecords(records, presetPeriod('tout'));
    expect(selected).toEqual(records);
    expect(selected).not.toBe(records);
  });

  it('resolvePeriodBounds : preset borné, tout et sans ancre sans borne', () => {
    expect(resolvePeriodBounds(presetPeriod('7j'), ANCHOR))
      .toEqual({ from: ANCHOR - PERIOD_MS['7j']!, to: ANCHOR });
    expect(resolvePeriodBounds(presetPeriod('tout'), ANCHOR)).toEqual({ from: null, to: null });
    expect(resolvePeriodBounds(presetPeriod('7j'), null)).toEqual({ from: null, to: null });
  });
});

describe('période personnalisée', () => {
  it('bornes libres inclusives des deux côtés', () => {
    const from = ANCHOR - 10 * DAY;
    const to = ANCHOR - 2 * DAY;
    const records = [at(-11 * DAY), { t: from }, at(-5 * DAY), { t: to }, at(-DAY)];
    expect(selectPeriodRecords(records, { kind: 'custom', from, to }))
      .toEqual([{ t: from }, at(-5 * DAY), { t: to }]);
  });

  it('bornes inversées tolérées : normalisées, même résultat', () => {
    const from = ANCHOR - 10 * DAY;
    const to = ANCHOR - 2 * DAY;
    const records = [at(-11 * DAY), at(-5 * DAY), at(-DAY)];
    expect(customPeriod(to, from)).toEqual({ kind: 'custom', from, to });
    expect(normalizePeriodSelection({ kind: 'custom', from: to, to: from }))
      .toEqual({ kind: 'custom', from, to });
    expect(selectPeriodRecords(records, { kind: 'custom', from: to, to: from }))
      .toEqual(selectPeriodRecords(records, { kind: 'custom', from, to }));
    expect(resolvePeriodBounds({ kind: 'custom', from: to, to: from }))
      .toEqual({ from, to });
  });

  it('bornes non finies : RangeError claire, pas un vide silencieux', () => {
    expect(() => customPeriod(Number.NaN, ANCHOR)).toThrow(RangeError);
    expect(() => selectPeriodRecords([at(0)], { kind: 'custom', from: 0, to: Infinity }))
      .toThrow(RangeError);
  });

  it('jours civils inclusifs depuis les champs date, inversion tolérée', () => {
    const selection = customPeriodFromDateInputs('2026-12-01', '2026-12-13');
    expect(selection).toEqual({
      kind: 'custom',
      from: new Date(2026, 11, 1).getTime(),
      to: new Date(2026, 11, 14).getTime() - 1,
    });
    expect(customPeriodFromDateInputs('2026-12-13', '2026-12-01')).toEqual(selection);
    // Dernier jour entier inclus, lendemain exclu.
    const records = [
      { t: new Date(2026, 11, 13, 23, 59, 59, 999).getTime() },
      { t: new Date(2026, 11, 14).getTime() },
      { t: new Date(2026, 10, 30, 23, 59, 59, 999).getTime() },
    ];
    expect(selectPeriodRecords(records, selection!)).toEqual([records[0]]);
  });

  it('dates invalides ou inexistantes : null', () => {
    expect(customPeriodFromDateInputs('', '2026-12-13')).toBeNull();
    expect(customPeriodFromDateInputs('13/12/2026', '2026-12-13')).toBeNull();
    expect(customPeriodFromDateInputs('2026-02-31', '2026-12-13')).toBeNull();
    expect(customPeriodFromDateInputs('2026-13-01', '2026-12-13')).toBeNull();
  });

  it('jour de changement d’heure : fin de journée civile, pas +24 h', () => {
    // 29/03/2026 en Europe/Paris dure 23 h (TZ du script test) ; ailleurs
    // le test vérifie au moins la borne = début du jour suivant - 1 ms.
    const selection = customPeriodFromDateInputs('2026-03-29', '2026-03-29');
    expect(selection).toEqual({
      kind: 'custom',
      from: new Date(2026, 2, 29).getTime(),
      to: new Date(2026, 2, 30).getTime() - 1,
    });
  });
});

describe('cas vides et libellés', () => {
  it('aucun relevé : vide pour preset comme custom, plage null', () => {
    expect(selectPeriodRecords([], presetPeriod('30j'))).toEqual([]);
    expect(selectPeriodRecords([], presetPeriod('tout'))).toEqual([]);
    expect(selectPeriodRecords([], { kind: 'custom', from: 0, to: ANCHOR })).toEqual([]);
    expect(recordsTimeRange([])).toBeNull();
  });

  it('aucun relevé dans la fenêtre custom : vide', () => {
    expect(selectPeriodRecords([at(0)], { kind: 'custom', from: 0, to: DAY })).toEqual([]);
  });

  it('recordsTimeRange ignore les t non finis', () => {
    expect(recordsTimeRange([at(-DAY), { t: Number.NaN }, at(0)]))
      .toEqual({ from: ANCHOR - DAY, to: ANCHOR });
  });

  it('dateInputValue : jour civil local, aller-retour', () => {
    expect(dateInputValue(new Date(2026, 11, 13, 23, 30).getTime())).toBe('2026-12-13');
    expect(dateInputValue(Number.NaN)).toBe('');
    const selection = customPeriodFromDateInputs('2026-12-01', '2026-12-13');
    if (selection?.kind !== 'custom') throw new Error('sélection custom attendue');
    expect(dateInputValue(selection.from)).toBe('2026-12-01');
    expect(dateInputValue(selection.to)).toBe('2026-12-13');
  });

  it('periodLabel : presets historiques, custom fr-FR', () => {
    expect(periodLabel(presetPeriod('30j'))).toBe('30j');
    expect(periodLabel(presetPeriod('tout'))).toBe('tout');
    expect(periodLabel(customPeriodFromDateInputs('2026-12-01', '2026-12-13')!))
      .toBe('du 01/12/2026 au 13/12/2026');
    expect(periodLabel(customPeriodFromDateInputs('2026-12-13', '2026-12-13')!))
      .toBe('le 13/12/2026');
  });
});
