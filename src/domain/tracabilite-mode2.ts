import type { Mode2Decision } from './mode2-rule';

/** Traçabilité en observation, étape 5 du 18/12/2026.
 * La fonction pure evaluateMode2 reste sans effet de bord ;
 * l'appelant construit et conserve ces entrées. */
export interface DecisionLogEntry {
  t: number;
  action: Mode2Decision['action'];
  mode: Mode2Decision['mode'];
  category: string;
  reasons: string[];
  warnings: string[];
  entryDeltaHa: number | null;
  exitDeltaHa: number | null;
}

export function decisionLogEntry(t: number, d: Mode2Decision): DecisionLogEntry {
  return {
    t, action: d.action, mode: d.mode, category: d.category,
    reasons: [...d.reasons], warnings: [...d.warnings],
    entryDeltaHa: d.entryDeltaHa, exitDeltaHa: d.exitDeltaHa,
  };
}

/** Compteur dérivé des logs, jour calendaire local, observation sans limite dure. */
export function cyclesParJour(entries: DecisionLogEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of entries) {
    if (e.action !== 'entrer') continue;
    const day = new Date(e.t).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return counts;
}

/** Persistance : seulement les décisions entrée/sortie/pause, pas chaque
 * évaluation sans changement. Rétention un an glissant, revues printemps 2027.
 * Stockage prévu IndexedDB côté application, dérivation du compteur. */
export const RETENTION_LOGS_JOURS = 365;
export function decisionsAPersister(entries: DecisionLogEntry[]): DecisionLogEntry[] {
  return entries.filter((e) => e.action === 'entrer' || e.action === 'sortir' || e.action === 'pause');
}
