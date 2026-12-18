import { describe, expect, it } from 'vitest';
import { deserialiserLogs, serialiserLogs } from './decision-log-store';

describe('persistance logs, étape 9', () => {
  it('survie simulée : écrire, vider mémoire, relire', () => {
    const now = new Date(2026, 11, 18, 22).getTime();
    const raw = serialiserLogs([{
      t: now, action: 'entrer', mode: 2, category: 'entree',
      reasons: ['conditions remplies'], warnings: [],
      entryDeltaHa: 1, exitDeltaHa: 0.5,
    }, {
      t: now, action: 'rester-mode2', mode: 2, category: 'rester',
      reasons: [], warnings: [], entryDeltaHa: 1, exitDeltaHa: 0.5,
    }], now);
    const relus = deserialiserLogs(raw).entries;
    expect(relus).toHaveLength(1);
    expect(relus[0]!.action).toBe('entrer');
  });
});
