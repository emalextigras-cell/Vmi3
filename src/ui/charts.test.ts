import { describe, expect, it } from 'vitest';
import { prepareRows, usableValue } from '../domain/quality';
import type { VmiRecord } from '../domain/records';
import {
  breakThresholdMs, buildSegments, deterministicShownScatterPoints,
  deterministicShownTimePoints, scatterNearbyCount,
  scatterSelectionStillValid, selectScatterPoint,
  timeChartStep, type ChartPoint, type ScatterPoint,
} from './Charts';
import { historicalPointReason } from './tabs/GraphiquesTab';
import { mode2Config, DEFAULT_THRESHOLDS } from '../domain/regulation';

const H = 3_600_000;
const pt = (h: number, v: number | null, excluded = false): ChartPoint =>
  ({ t: h * H, v, excluded });

describe('buildSegments (trous et pics des graphiques)', () => {
  it('vrai trou > seuil : rupture, aucune liaison', () => {
    const { solid, bridges } = buildSegments(
      [pt(0, 10), pt(1, 11), pt(20, 12), pt(21, 13)], 6 * H);
    expect(solid).toHaveLength(2);
    expect(bridges).toHaveLength(0);
  });

  it('valeur exclue entre deux mesures proches : liaison pointillée, pas de pic', () => {
    const { solid, bridges } = buildSegments(
      [pt(0, 3), pt(1, null, true), pt(2, 4)], 6 * H);
    expect(bridges).toHaveLength(1);
    expect(bridges[0]![0].v).toBe(3);
    expect(bridges[0]![1].v).toBe(4);
    expect(solid.flat().map((p) => p.v)).toEqual([3, 4]);
  });

  it('mesure isolée entre deux trous : segment d’un point (dessiné en point)', () => {
    const { solid } = buildSegments([pt(0, 10), pt(20, 12), pt(40, 11)], 6 * H);
    expect(solid.map((s) => s.length)).toEqual([1, 1, 1]);
  });

  it('montée régulière type chauffe poêle : trait plein conservé', () => {
    const pts = [18, 19.5, 21, 22.5, 23.5].map((v, i) => pt(i, v));
    const { solid, bridges } = buildSegments(pts, 6 * H);
    expect(solid).toHaveLength(1);
    expect(solid[0]).toHaveLength(5);
    expect(bridges).toHaveLength(0);
  });

  it('seuil de rupture : plancher 4 h, intervalles nuls ignorés', () => {
    const series = [{ label: 'x', color: '#000', points: [pt(0, 1), pt(0, 2), pt(0, 3)] }];
    expect(breakThresholdMs(series)).toBe(4 * H);
  });
});

function record(t: number, patch: Partial<VmiRecord>): VmiRecord {
  return {
    t, rawDate: '', reconstructed: false, event: null, mode: null, consRes: null, consHydroR: null, consTmax: null,
    seasonCode: null, systemStateCode: null, failureCode: null, speedCode: null, airflow: 121, rpm: 1300, pwm: null, volume: 337,
    durationDays: null, filterIndexPct: null, motorPressure: null, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null,
    outdoorTemp: 4, probeTemp: 5, probeHumidity: 90,
    incomingTemp: 4, incomingHumidity: 95,
    salonTemp: 20, salonHumidity: 48, source: 'ble', ...patch,
  };
}

describe('usableValue (valeurs dessinées)', () => {
  it('placeholder 20 °C / 50 % : exclu des graphiques, pas dessiné en pic', () => {
    const placeholder = record(H, {
      salonTemp: 20, salonHumidity: 50, probeTemp: 20, probeHumidity: 50,
      incomingTemp: 20, incomingHumidity: 50,
    });
    const { rows } = prepareRows([record(0, {}), placeholder, record(2 * H, {})]);
    expect(rows[1]!.placeholder).toBe(true);
    expect(usableValue(rows[1]!, 'incomingTemp')).toBeNull();
    expect(usableValue(rows[1]!, 'incomingHumidity')).toBeNull();
    expect(usableValue(rows[0]!, 'incomingTemp')).toBe(4);
  });

  it('placeholder partiel (2 sondes à 20/50) : exclu aussi', () => {
    const partial = record(H, {
      salonTemp: 20, salonHumidity: 50, probeTemp: 12.7, probeHumidity: 88,
      incomingTemp: 20, incomingHumidity: 50, outdoorTemp: 20,
    });
    const { rows } = prepareRows([record(0, {}), partial, record(2 * H, {})]);
    expect(rows[1]!.placeholder).toBe(true);
    expect(usableValue(rows[1]!, 'incomingTemp')).toBeNull();
  });

  it('date reconstruite : relevé gardé, marqué reconstructed', () => {
    const { rows } = prepareRows([record(0, { reconstructed: true })]);
    expect(rows[0]!.record.reconstructed).toBe(true);
    expect(usableValue(rows[0]!, 'salonTemp')).toBe(20);
  });
});

import { nearestTime, xTicks } from './Charts';

describe('lecture précise des graphiques', () => {
  it('nearestTime : instant valide le plus proche du curseur', () => {
    expect(nearestTime([0, H, 2 * H], 1.4 * H)).toBe(H);
    expect(nearestTime([0, H, 2 * H], 1.6 * H)).toBe(2 * H);
    expect(nearestTime([], 0)).toBeNull();
  });

  it('24 h : graduations horaires toutes les 3 h, pas seulement des dates', () => {
    const start = new Date(2026, 11, 14, 0, 0).getTime();
    const ticks = xTicks(start, start + 24 * H);
    expect(ticks.map((t) => t.label)).toEqual(
      ['0 h', '3 h', '6 h', '9 h', '12 h', '15 h', '18 h', '21 h', '0 h']);
  });

  it('longue période : graduations en dates', () => {
    const ticks = xTicks(0, 30 * 24 * H);
    expect(ticks).toHaveLength(3);
    expect(ticks[0]!.label).not.toContain(' h');
  });
});


describe('points de corrélation identifiables', () => {
  it('sous-échantillonnage déterministe un sur k, mêmes indices', () => {
    const points: ScatterPoint[] = Array.from({ length: 4501 }, (_, i) => ({ x: i, y: i }));
    const first = deterministicShownScatterPoints(points);
    const second = deterministicShownScatterPoints(points);
    expect(first.map((p) => p.index)).toEqual(second.map((p) => p.index));
    expect(first[0]?.step).toBe(3);
    expect(first.length).toBeLessThanOrEqual(1500);
    expect(first).toHaveLength(1500);
    expect(first[first.length - 1]?.index).toBe(4500);
  });

  it('verts rares hors pas : tous dessinés, borne et dernier tenus', () => {
    // 3 002 points : pas 3. Le petit groupe vert aux indices
    // 1, 2, 4, 5 ne contient aucun multiple de 3 : l'ancien
    // échantillonnage le rendait invisible alors que le compteur
    // métier annonçait quatre points verts.
    const green = new Set([1, 2, 4, 5]);
    const points: ScatterPoint[] = Array.from({ length: 3002 }, (_, i) =>
      ({ x: i, y: i, highlight: green.has(i) }));
    const shown = deterministicShownScatterPoints(points);
    const shownIndices = shown.map((p) => p.index);
    expect([...green].every((index) => shownIndices.includes(index))).toBe(true);
    expect(shown.filter((p) => p.point.highlight)).toHaveLength(green.size);
    expect(shown.length).toBeLessThanOrEqual(1500);
    expect(shownIndices).toEqual([...shownIndices].sort((a, b) => a - b));
    expect(new Set(shownIndices).size).toBe(shownIndices.length);
    expect(shown[shown.length - 1]?.index).toBe(3001);
  });

  it('pas de chute de densité dès la borne dépassée', () => {
    // Cas fautif historique : 1501 éligibles donnaient environ 751
    // dessinés (pas entier 2). Voisin sain : 1500 éligibles tous
    // dessinés, et la borne reste tenue au-delà.
    const at = (count: number) => deterministicShownScatterPoints(
      Array.from({ length: count }, (_, i) => ({ x: i, y: i })));
    expect(at(1500)).toHaveLength(1500);
    expect(at(1501)).toHaveLength(1500);
    expect(at(1501)[1499]?.index).toBe(1500);
    expect(at(3002)).toHaveLength(1500);
    expect(at(3002)[0]?.step).toBe(2);
  });

  it('verts trop nombreux pour la borne : échantillonnés, pas débordés', () => {
    const points: ScatterPoint[] = Array.from({ length: 4501 }, (_, i) =>
      ({ x: i, y: i, highlight: i < 4500 }));
    const shown = deterministicShownScatterPoints(points);
    expect(shown.length).toBeLessThanOrEqual(1500);
    expect(shown.filter((p) => p.point.highlight).length).toBeGreaterThan(0);
    expect(shown.filter((p) => p.point.highlight).length).toBeLessThan(4500);
    expect(shown[shown.length - 1]?.index).toBe(4500);
    expect(deterministicShownScatterPoints(points).map((p) => p.index))
      .toEqual(shown.map((p) => p.index));
  });

  it('toucher : point le plus proche et superposition comptée', () => {
    const points: ScatterPoint[] = [
      { x: 0, y: 0, detail: 'a' }, { x: 1, y: 1, detail: 'b' },
      { x: 2, y: 0, detail: 'c' }, { x: 50, y: 50, detail: 'loin' },
    ];
    const shown = deterministicShownScatterPoints(points);
    const picked = selectScatterPoint(shown, 0.4, 0.2,
      (point) => ({ cx: point.x, cy: point.y }));
    expect(picked?.shown.point.detail).toBe('a');
    expect(picked?.nearbyCount).toBe(2);
  });

  it('dernier relevé toujours dessiné, borne tenue', () => {
    for (const count of [3002, 4502, 6000, 6001]) {
      const points: ScatterPoint[] = Array.from(
        { length: count }, (_, i) => ({ x: i, y: i }));
      const shown = deterministicShownScatterPoints(points);
      expect(shown.length).toBeLessThanOrEqual(1500);
      expect(shown[shown.length - 1]?.index).toBe(count - 1);
    }
  });

  it('superposition comptée sur tous les éligibles, pas l’échantillon', () => {
    // 4 502 points : pas 4, seul un point du groupe serré sur quatre
    // est dessiné, mais le compteur doit annoncer tout le groupe.
    const points: ScatterPoint[] = Array.from({ length: 4502 }, (_, i) =>
      (i < 40 ? { x: 0, y: 0 } : { x: 100 + i, y: 100 + i }));
    const shown = deterministicShownScatterPoints(points);
    const picked = selectScatterPoint(shown, 0, 0,
      (point) => ({ cx: point.x, cy: point.y }),
      8, points, 28);
    expect(picked?.shown.index).toBe(0);
    expect(picked?.nearbyCount).toBe(39);
    expect(scatterNearbyCount(points, 0,
      (point) => ({ cx: point.x, cy: point.y }))).toBe(39);
  });

  it('toucher loin de tout point : aucune identification inventée', () => {
    const points: ScatterPoint[] = [{ x: 0, y: 0 }, { x: 10, y: 10 }];
    const shown = deterministicShownScatterPoints(points);
    expect(selectScatterPoint(shown, 200, 200,
      (point) => ({ cx: point.x, cy: point.y }),
      8, points, 28)).toBeNull();
  });

  it('nuit sans saison : non évaluable, jamais bloquée par la nuit', () => {
    const night = new Date(2026, 11, 20, 23, 0).getTime();
    const { rows } = prepareRows([record(night, {
      seasonCode: null, salonTemp: 22, salonHumidity: 55,
      incomingTemp: 8, incomingHumidity: 80,
    })]);
    const result = historicalPointReason(rows[0]!, mode2Config(DEFAULT_THRESHOLDS));
    expect(result.reason).toContain('nuit non évaluable (saison inconnue)');
    expect(result.reason).not.toContain('bloqué');
    expect(result.reason).not.toContain('pas de montée');
  });

  it('nuit saison hiver connue : raison réelle conservée', () => {
    const night = new Date(2026, 11, 20, 23, 0).getTime();
    const { rows } = prepareRows([record(night, {
      seasonCode: 1, salonTemp: 22, salonHumidity: 55,
      incomingTemp: 8, incomingHumidity: 80,
    })]);
    const result = historicalPointReason(rows[0]!, mode2Config(DEFAULT_THRESHOLDS));
    expect(result.reason).toContain('nuit d’hiver');
  });
});


describe('sous-échantillonnage temporel borné', () => {
  it('2 001 à 3 999 points : pas 2, jamais tous dessinés', () => {
    expect(timeChartStep(2000)).toBe(1);
    expect(timeChartStep(2001)).toBe(2);
    expect(timeChartStep(3999)).toBe(2);
    expect(timeChartStep(4000)).toBe(2);
    expect(timeChartStep(4001)).toBe(3);
    for (const count of [2001, 3000, 3999, 10000]) {
      const points = Array.from({ length: count }, (_, i) => pt(i, i));
      expect(deterministicShownTimePoints(points).length)
        .toBeLessThanOrEqual(2000);
    }
  });

  it('dernier point toujours dessiné, même hors multiple du pas', () => {
    for (const count of [4001, 10001]) {
      const points = Array.from({ length: count }, (_, i) => pt(i, i));
      const shown = deterministicShownTimePoints(points);
      expect(shown.length).toBeLessThanOrEqual(2000);
      expect(shown[0]?.t).toBe(0);
      expect(shown[shown.length - 1]?.t).toBe((count - 1) * H);
    }
  });

  it('série dense longue : pas de fausses ruptures d’échantillonnage', () => {
    // 50 000 relevés toutes les 15 min : l'ancien pas d'indice
    // espaçait les points dessinés de 6,25 h, au-delà du seuil de
    // trou de 4 h, et la courbe devenait 2 000 points isolés.
    const points = Array.from({ length: 50000 }, (_, i) =>
      ({ t: i * 900_000, v: i % 10 }));
    const shown = deterministicShownTimePoints(points);
    expect(shown.length).toBeLessThanOrEqual(2000);
    const { solid, bridges } = buildSegments(shown, 4 * H);
    expect(solid).toHaveLength(1);
    expect(bridges).toHaveLength(0);
    expect(solid[0]?.[solid[0].length - 1]?.t).toBe(49999 * 900_000);
  });

  it('mesure isolée entre deux trous : marqueur gardé après échantillonnage', () => {
    const points = [
      ...Array.from({ length: 3001 }, (_, i) => pt(i, 10)),
      pt(3021, 99),
      ...Array.from({ length: 3000 }, (_, i) => pt(3042 + i, 10)),
    ];
    const shown = deterministicShownTimePoints(points);
    expect(shown.length).toBeLessThanOrEqual(2000);
    expect(shown.some((point) => point.v === 99)).toBe(true);
    const { solid } = buildSegments(shown, 4 * H);
    expect(solid.some((seg) => seg.length === 1 && seg[0]?.v === 99)).toBe(true);
  });

  it('valeur exclue dans une longue série : liaison pointillée, pas trait plein', () => {
    const points = Array.from({ length: 3001 }, (_, i) =>
      pt(i, i === 1500 ? null : 10, i === 1500));
    const shown = deterministicShownTimePoints(points);
    expect(shown.length).toBeLessThanOrEqual(2000);
    const { solid, bridges } = buildSegments(shown, 4 * H);
    expect(solid).toHaveLength(2);
    expect(bridges).toHaveLength(1);
    expect(bridges[0]?.[0].t).toBe(1499 * H);
    expect(bridges[0]?.[1].t).toBe(1501 * H);
  });

  it('valeurs exclues nombreuses : borne tenue, dernier valide dessiné, aucun trait plein par-dessus une exclue', () => {
    const points = Array.from({ length: 6000 }, (_, i) =>
      pt(i, i % 2 === 0 ? i : null, i % 2 !== 0));
    const shown = deterministicShownTimePoints(points);
    expect(shown.length).toBeLessThanOrEqual(2000);
    expect(shown.every((point) => point.v !== null)).toBe(true);
    expect(shown[shown.length - 1]?.t).toBe(5998 * H);
    const { solid } = buildSegments(shown, 4 * H);
    for (const seg of solid) {
      for (let i = 1; i < seg.length; i++) {
        // Deux valides dessinées en trait plein sont voisines dans
        // la série d'origine : aucune exclue entre elles.
        expect(seg[i]!.t - seg[i - 1]!.t).toBe(H);
      }
    }
    // Motif deux valides, une exclue, répété : l'ancien second
    // échantillonnage perdait tous les marqueurs nuls et dessinait
    // un trait plein par-dessus chaque valeur exclue.
    const patterned = Array.from({ length: 12000 }, (_, i) =>
      pt(i, i % 3 === 2 ? null : 10, i % 3 === 2));
    const shownPatterned = deterministicShownTimePoints(patterned);
    expect(shownPatterned.length).toBeLessThanOrEqual(2000);
    const patternedSegments = buildSegments(shownPatterned, 4 * H);
    for (const seg of patternedSegments.solid) {
      for (let i = 1; i < seg.length; i++) {
        expect(seg[i]!.t - seg[i - 1]!.t).toBe(H);
      }
    }
  });

  it('sélection nuage réinitialisée quand les points changent', () => {
    const selected = { index: 1, x: 2, y: 3, detail: 'relevé A' };
    expect(scatterSelectionStillValid(selected, [
      { x: 0, y: 0 }, { x: 2, y: 3, detail: 'relevé A' },
    ])).toBe(true);
    expect(scatterSelectionStillValid(selected, [
      { x: 0, y: 0 }, { x: 2, y: 3, detail: 'relevé B' },
    ])).toBe(false);
    expect(scatterSelectionStillValid(selected, [{ x: 0, y: 0 }])).toBe(false);
    expect(scatterSelectionStillValid(null, [])).toBe(false);
    // Même indice, mêmes valeurs, mais mise en évidence changée par
    // un seuil : ce n'est plus le même état de relevé.
    expect(scatterSelectionStillValid(
      { ...selected, highlight: true },
      [{ x: 0, y: 0 }, { x: 2, y: 3, detail: 'relevé A', highlight: false }],
    )).toBe(false);
  });
});
