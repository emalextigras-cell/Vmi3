import { describe, expect, it } from 'vitest';
import { observationsMode2 } from './observation-mode2';

describe('observation mode 2, étape 7', () => {
  it('trois identifiants, aucun pouvoir bloquant dans la sortie', () => {
    const obs = observationsMode2({ stockLent: 8.9, salonRhPct: 48 });
    expect(obs.map((o) => o.id)).toEqual([
      'temp-prudente-dispersion', 'annonce-limite-48', 'stock-lent-9',
    ]);
    expect(obs[2]!.texte).toContain('déchargée');
  });
});
