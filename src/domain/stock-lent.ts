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
