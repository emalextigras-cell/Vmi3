import type { PreparedRow } from './quality';

/**
 * Politique d'âge unique des entrées issues de l'historique.
 * L'historique est téléchargé manuellement, environ une fois par
 * jour : chaque usage a donc une borne explicite, jamais un repli
 * illimité sur « le dernier relevé connu ».
 *
 * - État mode 2 : 3 h, le trou déjà toléré entre relevés contigus.
 *   Au-delà, on ne sait plus si la fenêtre est encore en cours.
 * - Programme : deux bornes distinctes. La médiane salon récente
 *   garde une fenêtre de 6 h de relevés, terminée au dernier relevé
 *   disponible ; ce dernier relevé peut avoir jusqu'à 26 h, un peu
 *   au-dessus du rythme de synchronisation quotidien. Séparer les
 *   deux évite un programme bloqué dès l'après-midi après une
 *   synchronisation le matin.
 * - Code Saison : 48 h. Ce code change lentement et l'historique
 *   n'est pas retéléchargé chaque soir, mais un code vieux de
 *   plusieurs semaines ne doit pas autoriser une nuit hors hiver.
 */
export const HISTORY_STATE_MAX_AGE_MS = 3 * 3_600_000;
export const HISTORY_RECENT_BASIS_WINDOW_MS = 6 * 3_600_000;
export const HISTORY_PROGRAMME_MAX_LATEST_AGE_MS = 26 * 3_600_000;
export const HISTORY_SEASON_MAX_AGE_MS = 48 * 3_600_000;

export function isHistoryFresh(
  at: number | null | undefined, now: number, maxAgeMs: number,
): boolean {
  return at !== null && at !== undefined
    && at <= now && now - at <= maxAgeMs;
}

/** Code Saison du relevé porteur le plus récent, seulement s'il est frais. */
export function recentSeasonCode(
  rows: readonly PreparedRow[], now: number,
  maxAgeMs = HISTORY_SEASON_MAX_AGE_MS,
): number | null {
  const carrier = [...rows]
    .filter((r) => r.record.seasonCode !== null && r.record.t <= now)
    .sort((a, b) => b.record.t - a.record.t)[0];
  return carrier && isHistoryFresh(carrier.record.t, now, maxAgeMs)
    ? carrier.record.seasonCode : null;
}

/** Âge du dernier relevé, null si aucun relevé passé. */
export function latestHistoryAgeMs(
  rows: readonly PreparedRow[], now: number,
): number | null {
  const latest = rows
    .filter((r) => r.record.t <= now)
    .reduce<number | null>(
      (max, r) => max === null ? r.record.t : Math.max(max, r.record.t), null);
  return latest === null ? null : now - latest;
}
