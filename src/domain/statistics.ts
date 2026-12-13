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
