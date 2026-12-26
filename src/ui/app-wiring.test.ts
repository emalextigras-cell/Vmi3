import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (path: string): string => readFileSync(
  new URL(path, import.meta.url), 'utf8');

describe('branchement App des seuils', () => {
  it('remonte Analyses jusqu’à App, donc jusqu’au rapport', () => {
    const app = source('./App.tsx');
    const analyses = source('./tabs/AnalysesTab.tsx');
    const regulation = source('./tabs/RegulationSection.tsx');

    // Régression lot 3 : tester commitThresholds seul laissait passer
    // un onThresholdsChange oublié dans App. Ce contrôle de câblage
    // suit la prop de bout en bout, sans rendu React ni données.
    expect(app).toMatch(
      /<AnalysesTab[\s\S]*?onThresholdsChange=\{setThresholds\}/);
    expect(analyses).toMatch(
      /<RegulationSection[\s\S]*?onThresholdsChange=\{onThresholdsChange\}/);
    expect(regulation).toContain(
      'commitThresholds(next, onThresholdsChange)');
    expect(app).toMatch(/<DonneesTab[\s\S]*?thresholds=\{thresholds\}/);
  });
});
