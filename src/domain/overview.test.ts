import { describe, expect, it } from 'vitest';
import { buildDataOverview, coverageEntries } from './overview';
import type { QualityReport } from './quality';

describe('buildDataOverview', () => {
  it('entrée vide : inconnus en null, jamais 0 inventé', () => {
    const o = buildDataOverview();
    expect(o.count).toBeNull();
    expect(o.bySource).toBeNull();
    expect(o.archiveCount).toBeNull();
  });
  it('compteurs fournis repris tels quels', () => {
    const o = buildDataOverview({ archiveCount: 6, conflicts: 0, duplicates: 3 });
    expect(o.archiveCount).toBe(6);
    expect(o.conflicts).toBe(0);
    expect(o.duplicates).toBe(3);
  });
});

describe('coverageEntries', () => {
  it('ratios bornés, non finis écartés, ordre stable', () => {
    const q = { coverage: { airflow: 1.4, salonTemp: 0.5, inconnu: Number.NaN } } as unknown as QualityReport;
    const entries = coverageEntries(q);
    expect(entries.map((e) => e.field)).toEqual(['salonTemp', 'airflow']);
    expect(entries[1]!.ratio).toBe(1);
  });
});
