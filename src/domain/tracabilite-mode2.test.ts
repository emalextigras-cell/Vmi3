import { describe, expect, it } from 'vitest';
import { cyclesParJour, decisionLogEntry } from './tracabilite-mode2';

describe('traçabilité mode 2, étape 5', () => {
  it('compteur dérivé des logs, jour calendaire local', () => {
    const base = {
      mode: 2 as const, category: 'entree', reasons: ['conditions remplies'],
      warnings: [], entryDeltaHa: 1, exitDeltaHa: 0.5,
      phase: 'mode2' as const, nextState: { phase: 'mode2' as const, since: 0 },
    };
    const entries = [
      decisionLogEntry(new Date(2026, 11, 18, 20).getTime(), { ...base, action: 'entrer' }),
      decisionLogEntry(new Date(2026, 11, 18, 21).getTime(), { ...base, action: 'rester-mode2' }),
      decisionLogEntry(new Date(2026, 11, 19, 9).getTime(), { ...base, action: 'entrer' }),
    ];
    expect([...cyclesParJour(entries).values()]).toEqual([1, 1]);
    expect(entries[0]!.reasons).toEqual(['conditions remplies']);
  });
});
