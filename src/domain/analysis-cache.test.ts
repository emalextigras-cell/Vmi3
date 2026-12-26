import { describe, expect, it } from 'vitest';
import { analysisRowsChanged } from './analysis-cache';
describe('analysisRowsChanged', () => {
  it('détecte contenu modifié mêmes clés et compteurs', () => {
    const a=[{key:'a',line:'1',partial:false},{key:'b',line:'2',partial:false}];
    expect(analysisRowsChanged(a,[a[0]!,{key:'b',line:'3',partial:false}])).toBe(true);
    expect(analysisRowsChanged(a,[...a])).toBe(false);
  });
});
