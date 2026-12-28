import { describe, expect, it } from 'vitest';
import {
  analysisRowsChanged, canRefreshAnalysisRows, snapshotAnalysisRows,
} from './analysis-cache';
describe('analysisRowsChanged', () => {
  it('détecte contenu modifié mêmes clés et compteurs', () => {
    const a=[{key:'a',line:'1',partial:false},{key:'b',line:'2',partial:false}];
    expect(analysisRowsChanged(a,[a[0]!,{key:'b',line:'3',partial:false}])).toBe(true);
    expect(analysisRowsChanged(a,[...a])).toBe(false);
    // Mutation du même objet : l'instantané de valeurs la détecte,
    // même si le stockage remplace normalement les lignes
    // (mergeHistoryRows, abandonAbsentPartials, normalizeHistoryRow).
    const snap = snapshotAnalysisRows(a);
    a[0]!.line = 'mutée';
    expect(analysisRowsChanged(snap, a)).toBe(true);
  });
});

describe('canRefreshAnalysisRows (course chargement et transfert)', () => {
  it('chargement local fini pendant transfert, aucune ligne reçue : rafraîchir', () => {
    expect(canRefreshAnalysisRows('downloading', 0, 'ready')).toBe(true);
    expect(canRefreshAnalysisRows('downloading', 0, 'error')).toBe(true);
  });
  it('flood commencé ou chargement en cours : cache figé', () => {
    expect(canRefreshAnalysisRows('downloading', 1, 'ready')).toBe(false);
    expect(canRefreshAnalysisRows('downloading', 0, 'loading')).toBe(false);
  });
  it('hors transfert : toujours rafraîchir', () => {
    expect(canRefreshAnalysisRows('idle', 0, 'loading')).toBe(true);
  });
});
