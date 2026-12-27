/**
 * Journal du décalage de l'horloge historique VMI.
 *
 * À chaque téléchargement, on enregistre l'heure réelle de réception de
 * la première ligne datée du flood et son horodatage brut. L'écart
 * d'heure du jour (heure brute − heure réelle, ramené à ±12 h) est une
 * borne d'avance si la première ligne est la plus récente du tampon :
 * elle a été produite au plus tard à la réception. Aucune correction
 * numérique n'est appliquée aux relevés : la série sert à trancher,
 * après plusieurs transferts, si le décalage est constant ou variable
 * (constaté ~+94 min le 14/12/2026, constance non prouvée).
 */
export interface ClockJournalEntry {
  /** Heure réelle (téléphone) de réception de la première ligne, ms. */
  receivedAt: number;
  /** Date brute de cette ligne, telle que reçue. */
  rawDate: string;
  /** Horodatage brut parsé, ms (peut être en 2018, horloge fausse). */
  rawTimestamp: number;
  /** Compteur de jours de fonctionnement de la ligne, si lisible. */
  durationDays: number | null;
  /**
   * Écart d'heure du jour brut − réel, minutes, ramené à (−720, 720].
   * Positif = horloge VMI en avance sur l'heure du jour.
   */
  timeOfDayAdvanceMinutes: number;
}

/** Nombre maximal d'entrées conservées (les plus récentes). */
export const CLOCK_JOURNAL_MAX = 50;

export function makeClockJournalEntry(
  receivedAt: number, rawDate: string, rawTimestamp: number,
  durationDays: number | null,
): ClockJournalEntry {
  const raw = new Date(rawTimestamp);
  const real = new Date(receivedAt);
  const rawMinutes = raw.getHours() * 60 + raw.getMinutes() + raw.getSeconds() / 60;
  const realMinutes = real.getHours() * 60 + real.getMinutes() + real.getSeconds() / 60;
  let advance = rawMinutes - realMinutes;
  if (advance > 720) advance -= 1440;
  if (advance <= -720) advance += 1440;
  return {
    receivedAt, rawDate, rawTimestamp, durationDays,
    timeOfDayAdvanceMinutes: Math.round(advance),
  };
}

export function isClockJournalEntry(value: unknown): value is ClockJournalEntry {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return typeof e.receivedAt === 'number' && Number.isFinite(e.receivedAt)
    && typeof e.rawDate === 'string'
    && typeof e.rawTimestamp === 'number' && Number.isFinite(e.rawTimestamp)
    && (e.durationDays === null
      || (typeof e.durationDays === 'number'
        && Number.isInteger(e.durationDays) && e.durationDays >= 0))
    && typeof e.timeOfDayAdvanceMinutes === 'number'
    && Number.isFinite(e.timeOfDayAdvanceMinutes)
    && e.timeOfDayAdvanceMinutes > -720
    && e.timeOfDayAdvanceMinutes <= 720;
}

/** Ajoute une entrée, triée par réception, bornée aux plus récentes. */
export function appendClockJournal(
  entries: readonly ClockJournalEntry[], entry: ClockJournalEntry,
): ClockJournalEntry[] {
  return [...entries, entry]
    .sort((a, b) => a.receivedAt - b.receivedAt)
    .slice(-CLOCK_JOURNAL_MAX);
}
