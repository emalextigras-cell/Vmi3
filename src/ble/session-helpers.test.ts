import { describe, expect, it } from 'vitest';
import { strategyFor, withTimeout } from './session-helpers';

describe('strategyFor', () => {
  it('natif : découverte complète dès la première tentative, sans stabilisation', () => {
    for (const attempt of [1, 2, 3]) {
      const s = strategyFor(attempt, true);
      expect(s.fullDiscovery).toBe(true);
      expect(s.skipNotifications).toBe(false);
      expect(s.settleAfterConnect).toBe(false);
    }
    expect(strategyFor(2, true).commandFirst).toBe(true);
  });
  it('web : sonde puis standard puis commande d’abord longue', () => {
    expect(strategyFor(1).skipNotifications).toBe(true);
    expect(strategyFor(2).name).toContain('standard');
    expect(strategyFor(3).fullDiscovery).toBe(true);
    expect(strategyFor(3).settleAfterConnect).toBe(true);
  });
});

describe('withTimeout', () => {
  it('rejette en TimeoutError après le délai', async () => {
    await expect(withTimeout(new Promise(() => undefined), 5, 'étape'))
      .rejects.toMatchObject({ name: 'TimeoutError' });
  });
  it('laisse passer une résolution rapide', async () => {
    await expect(withTimeout(Promise.resolve(42), 1000, 'étape')).resolves.toBe(42);
  });
});
