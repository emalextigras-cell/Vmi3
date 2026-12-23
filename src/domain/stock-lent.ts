/** Filtre passe-bas stock d'humidité lent, règle 18/12/2026.
 * Formulation figée : 0,95 ancien + 0,05 mesure chaque heure.
 * Implémentation : exponentielle alpha = 1 - exp(-dt/tau),
 * tau environ 19,5 h, qui redonne 0,05 à dt = 1 h. Précision
 * d'implémentation visible, pas changement de règle. */
export const TAU_STOCK_LENT_H = -1 / Math.log(0.95);

export function majStockLent(stock: number, mesure: number, dtH: number): number {
  if (dtH < 0) throw new Error('dt négatif refusé pour le stock lent');
  if (dtH === 0) return stock;
  const alpha = 1 - Math.exp(-dtH / TAU_STOCK_LENT_H);
  return (1 - alpha) * stock + alpha * mesure;
}
export const maj_stock_lent = majStockLent;

import { absoluteHumidity } from './psychrometry';
import type { VmiRecord } from './records';

/** Seuils figés le 19/12/2026, avant observation. Ne pas déplacer. */
export const STOCK_SEUIL_ABSOLU_GM3 = 9;
export const STOCK_CHAUFFE_H = 40;
export const STOCK_FENETRE_RELATIVE_J = 7;
export const STOCK_TROUS_MAX = 0.2;

export interface StockLentSnapshot {
  valueGm3: number | null;
  percentile: number | null;
  ageMs: number | null;
  classe: 'haut' | 'bas' | 'inconnu';
  quantile25Gm3: number | null;
  relativeClasse: 'haut' | 'bas' | 'inconnu';
  holesShare7d: number | null;
  dataDays: number;
  unavailableReason: string | null;
}

function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  if (low === high) return sorted[low]!;
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (pos - low);
}

/**
 * Stock lent exact du critère figé, fonction pure non branchée.
 * Mesure : humidité absolue salon Magnus g/m³. Filtre tau ~19,5 h,
 * initialisé à la première mesure, indisponible avant 40 h de chauffe.
 * Relatif : quantile 25 % du stock des 7 derniers jours, seulement
 * après 7 jours + 40 h et au plus 20 % de trous horaires.
 */
export function stockLentSnapshot(
  records: readonly VmiRecord[], atMs: number,
): StockLentSnapshot {
  const points = records
    .filter((r) => Number.isFinite(r.t) && r.t <= atMs
      && r.salonTemp !== null && r.salonHumidity !== null)
    .map((r) => ({
      t: r.t,
      ha: absoluteHumidity(r.salonTemp!, r.salonHumidity!),
    }))
    .filter((p): p is { t: number; ha: number } => p.ha !== null)
    .sort((a, b) => a.t - b.t);
  if (!points.length) {
    return {
      valueGm3: null, percentile: null, ageMs: null, classe: 'inconnu',
      quantile25Gm3: null, relativeClasse: 'inconnu', holesShare7d: null,
      dataDays: 0, unavailableReason: 'aucune mesure salon utilisable',
    };
  }
  const series: { t: number; stock: number }[] = [];
  let stock = points[0]!.ha;
  series.push({ t: points[0]!.t, stock });
  for (let i = 1; i < points.length; i++) {
    const dtH = (points[i]!.t - points[i - 1]!.t) / 3_600_000;
    stock = majStockLent(stock, points[i]!.ha, dtH);
    series.push({ t: points[i]!.t, stock });
  }
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const spanH = (last.t - first.t) / 3_600_000;
  const dataDays = spanH / 24;
  const ageMs = Math.max(0, atMs - last.t);
  if (spanH < STOCK_CHAUFFE_H) {
    return {
      valueGm3: null, percentile: null, ageMs, classe: 'inconnu',
      quantile25Gm3: null, relativeClasse: 'inconnu', holesShare7d: null,
      dataDays, unavailableReason: 'chauffe du stock sous 40 h',
    };
  }
  const windowStart = last.t - STOCK_FENETRE_RELATIVE_J * 24 * 3_600_000;
  const windowSeries = series.filter((p) => p.t >= windowStart);
  const expected = STOCK_FENETRE_RELATIVE_J * 24 + 1;
  const holesShare7d = Math.max(0, Math.min(1, 1 - windowSeries.length / expected));
  const enoughRelative = spanH >= STOCK_FENETRE_RELATIVE_J * 24 + STOCK_CHAUFFE_H;
  const quantile25Gm3 = enoughRelative && holesShare7d <= STOCK_TROUS_MAX
    ? quantile(windowSeries.map((p) => p.stock), 0.25)
    : null;
  const percentile = quantile25Gm3 === null ? null
    : windowSeries.filter((p) => p.stock <= stock).length / windowSeries.length * 100;
  return {
    valueGm3: stock,
    percentile,
    ageMs,
    classe: stock >= STOCK_SEUIL_ABSOLU_GM3 ? 'haut' : 'bas',
    quantile25Gm3,
    relativeClasse: quantile25Gm3 === null ? 'inconnu'
      : stock < quantile25Gm3 ? 'bas' : 'haut',
    holesShare7d,
    dataDays,
    unavailableReason: quantile25Gm3 === null
      ? !enoughRelative
        ? 'relatif indisponible avant 7 jours plus 40 h de chauffe'
        : 'relatif indisponible : plus de 20 % de trous sur 7 jours'
      : null,
  };
}
