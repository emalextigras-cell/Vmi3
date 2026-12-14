import { describe, expect, it } from 'vitest';
import {
  consDpLabel, consHydroRLabel, consResLabel, failureLabel, modeLabel,
  seasonLabel, SOURCE_NOTE, systemStateLabel,
} from './labels';

describe('étiquettes sourcées (on ne suppose pas)', () => {
  it('mode, saison, état système documentés, inconnus bruts', () => {
    expect(modeLabel(0)).toBe('Mode 0 — arrêt');
    expect(modeLabel(1)).toBe('Mode 1 — Eco');
    expect(modeLabel(2)).toBe('Mode 2 — Standard');
    expect(modeLabel(3)).toBe('Mode 3 — Comfort');
    expect(modeLabel(7)).toContain('brut, non documenté');
    expect(seasonLabel(0)).toBe('Saison 0 — été (documenté)');
    expect(seasonLabel(0)).not.toContain('usine');
    expect(seasonLabel(1)).toBe('Saison 1 — hiver');
    expect(seasonLabel(2)).toBe('Saison 2 — intersaison');
    expect(seasonLabel(9)).toContain('brut');
    expect(systemStateLabel(4)).toBe('État système 4 — normal');
    expect(systemStateLabel(0)).toBe('État système 0 — boost');
    expect(systemStateLabel(8)).toContain('brut');
  });

  it('panne : seul 0 étiqueté, autres codes bruts', () => {
    expect(failureLabel(0)).toBe('Panne 0 — aucune');
    expect(failureLabel(16)).toContain('signification non documentée');
  });

  it('Cons Res 4 = minimum par défaut, jamais désactivé', () => {
    expect(consResLabel(4)).toContain('minimum par défaut');
    expect(consResLabel(4)).not.toContain('désactivé');
    expect(consResLabel(15)).toContain('12–18');
  });

  it('Cons HydroR 0 prudent, Cons Dp brut/10 unité non confirmée', () => {
    expect(consHydroRLabel(0)).toContain('à confirmer');
    expect(consDpLabel(112)).toContain('11,2');
    expect(consDpLabel(112)).toContain('unité Pa non confirmée');
  });

  it('la note de source dit la limite firmware', () => {
    expect(SOURCE_NOTE).toContain('ventilairsec2mqtt');
    expect(SOURCE_NOTE).toContain('non confirmé sur firmware 6.4.2');
  });
});
