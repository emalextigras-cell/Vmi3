export interface AnalysisCacheRow { key: string; line: string; partial: boolean; abandoned?: boolean }

/** Copie des valeurs : détecte aussi une mutation du même objet ligne. */
export function snapshotAnalysisRows(
  rows: readonly AnalysisCacheRow[],
): AnalysisCacheRow[] {
  return rows.map((row) => ({
    key: row.key, line: row.line, partial: row.partial,
    ...(row.abandoned === undefined ? {} : { abandoned: row.abandoned }),
  }));
}

export function analysisRowsChanged(
  prev: readonly AnalysisCacheRow[], next: readonly AnalysisCacheRow[],
): boolean {
  if (prev.length !== next.length) return true;
  return next.some((row, i) => row.key !== prev[i]?.key
    || row.line !== prev[i]?.line || row.partial !== prev[i]?.partial
    || row.abandoned !== prev[i]?.abandoned);
}

/**
 * Le cache d'analyses est figé pendant le flood, sauf le cas précis où
 * le chargement local initial finit après le début du transfert et
 * avant toute ligne reçue : sans cette exception, les analyses
 * restaient vides alors que l'historique local était disponible.
 */
export function canRefreshAnalysisRows(
  historyStatus: string, receivedRows: number, storageState: string,
): boolean {
  return historyStatus !== 'downloading'
    || (receivedRows === 0 && storageState !== 'loading');
}
