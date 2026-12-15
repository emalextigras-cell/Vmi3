/** Statistiques robustes : Vmi2 n'utilise que des médianes, à raison pour
 * des données capteurs bruitées. Repris tel quel. */

export function median(values: readonly number[]): number | null {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const a = sorted[mid - 1] ?? 0;
  const b = sorted[mid] ?? 0;
  return a + (b - a) / 2;
}

export function medianOfNullable(values: readonly (number | null)[]): number | null {
  return median(values.filter((v): v is number => v !== null));
}

/** Médiane pondérée : poids par valeur (ex. récence). Même esprit
 * robuste que la médiane simple, les jours récents comptent plus. */
export function weightedMedian(
  pairs: readonly { value: number; weight: number }[],
): number | null {
  const present = pairs.filter((p) => Number.isFinite(p.value) && p.weight > 0)
    .sort((a, b) => a.value - b.value);
  if (present.length === 0) return null;
  const half = present.reduce((sum, p) => sum + p.weight, 0) / 2;
  let acc = 0;
  for (const p of present) {
    acc += p.weight;
    if (acc >= half) return p.value;
  }
  return present[present.length - 1]!.value;
}
