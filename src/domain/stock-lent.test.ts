import { describe, expect, it } from 'vitest';
import { majStockLent, TAU_STOCK_LENT_H } from './stock-lent';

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
