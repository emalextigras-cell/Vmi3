export interface AnalysisCacheRow { key: string; line: string; partial: boolean; abandoned?: boolean }
export function analysisRowsChanged(prev: readonly AnalysisCacheRow[], next: readonly AnalysisCacheRow[]): boolean {
  if (prev.length !== next.length) return true;
  return next.some((row, i) => row !== prev[i] && (row.key !== prev[i]?.key || row.line !== prev[i]?.line || row.partial !== prev[i]?.partial || row.abandoned !== prev[i]?.abandoned));
}
