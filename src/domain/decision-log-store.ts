import type { DecisionLogEntry } from './tracabilite-mode2';
import { decisionsAPersister, RETENTION_LOGS_JOURS } from './tracabilite-mode2';

/** Branchement persistance logs, étape 9 du 18/12/2026.
 * Écriture par l'appelant, fonction pure intacte. Purge à l'écriture,
 * rétention un an glissant. Erreur IndexedDB : mode dégradé explicite,
 * logs non persistés, jamais bug silencieux. */
const KEY = 'vmi3-decision-logs';

export function purgerLogs(entries: DecisionLogEntry[], now: number): DecisionLogEntry[] {
  const cutoff = now - RETENTION_LOGS_JOURS * 86_400_000;
  return decisionsAPersister(entries).filter((e) => e.t >= cutoff);
}

export function serialiserLogs(entries: DecisionLogEntry[], now: number): string {
  return JSON.stringify(purgerLogs(entries, now));
}

export function deserialiserLogs(raw: string | null): { ok: boolean; entries: DecisionLogEntry[] } {
  if (!raw) return { ok: true, entries: [] };
  try {
    const parsed = JSON.parse(raw) as DecisionLogEntry[];
    return Array.isArray(parsed) ? { ok: true, entries: parsed } : { ok: false, entries: [] };
  } catch {
    return { ok: false, entries: [] };
  }
}

export { KEY as DECISION_LOGS_KEY };
