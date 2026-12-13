/**
 * Sélection de période des analyses — logique pure, sans dépendance UI.
 *
 * Deux formes :
 * - `preset` : fenêtre relative (24 h, 7 j, 30 j, 90 j, tout) ancrée sur
 *   le relevé le plus récent de l'ensemble fourni (comme l'ancien
 *   filtrage d'App : `r.t >= dernier.t - span`), jamais sur `Date.now()` :
 *   un historique ancien reste analysable tel quel.
 * - `custom` : bornes libres `from`/`to` en ms epoch, **inclusives** des
 *   deux côtés. Des bornes inversées sont tolérées et normalisées
 *   (échange), jamais une erreur silencieuse ni un ensemble vide ;
 *   seules des bornes non finies (NaN/Infinity) lèvent une `RangeError`.
 *
 * Repris sélectivement de Vmi2 (`analysis-selection.js`) : jours civils
 * locaux inclusifs pour la période personnalisée (début du premier jour
 * au début du jour suivant exclu, soit fin du dernier jour incluse,
 * correct aux changements d'heure). Contrairement à Vmi2, l'éligibilité
 * (quarantaine dates implausibles) reste la responsabilité de l'appelant :
 * passer ici les relevés déjà éligibles (`allRecords.eligible`).
 */

export type PeriodId = '24h' | '7j' | '30j' | '90j' | 'tout';

export const PERIOD_IDS: readonly PeriodId[] = ['24h', '7j', '30j', '90j', 'tout'];

export const PERIOD_MS: Record<PeriodId, number | null> = {
  '24h': 86_400_000, '7j': 7 * 86_400_000, '30j': 30 * 86_400_000,
  '90j': 90 * 86_400_000, tout: null,
};

export type PeriodSelection =
  | { kind: 'preset'; id: PeriodId }
  | { kind: 'custom'; from: number; to: number };

export function presetPeriod(id: PeriodId): PeriodSelection {
  return { kind: 'preset', id };
}

/** Bornes custom normalisées : inversion tolérée, non-fini = RangeError. */
export function customPeriod(from: number, to: number): PeriodSelection {
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw new RangeError(`Bornes de période personnalisée non finies : ${from} / ${to}`);
  }
  return from <= to
    ? { kind: 'custom', from, to }
    : { kind: 'custom', from: to, to: from };
}

/** Forme canonique d'une sélection (custom inversée échangée). */
export function normalizePeriodSelection(selection: PeriodSelection): PeriodSelection {
  return selection.kind === 'custom'
    ? customPeriod(selection.from, selection.to)
    : selection;
}

export interface ResolvedPeriodBounds {
  /** Borne basse inclusive (ms), `null` = sans borne basse. */
  from: number | null;
  /** Borne haute inclusive (ms), `null` = sans borne haute. */
  to: number | null;
}

/**
 * Bornes effectives d'une sélection.
 * - `custom` : ses bornes normalisées.
 * - `preset` borné : `[anchorT - span, anchorT]`, où `anchorT` est
 *   l'horodatage du relevé le plus récent. Sans ancre finie (aucun
 *   relevé), la fenêtre est sans borne : il n'y a rien à ancrer, et
 *   l'ensemble filtré est de toute façon vide côté appelant.
 * - `preset` `tout` : sans borne.
 */
export function resolvePeriodBounds(
  selection: PeriodSelection, anchorT?: number | null,
): ResolvedPeriodBounds {
  if (selection.kind === 'custom') {
    const normalized = customPeriod(selection.from, selection.to);
    return normalized.kind === 'custom'
      ? { from: normalized.from, to: normalized.to }
      : { from: null, to: null };
  }
  const span = PERIOD_MS[selection.id];
  if (span === null || anchorT === null || anchorT === undefined
    || !Number.isFinite(anchorT)) {
    return { from: null, to: null };
  }
  return { from: anchorT - span, to: anchorT };
}

/**
 * Relevés de la période, ordre d'entrée préservé, entrée jamais mutée.
 * L'ancre des presets est le `t` fini maximal (pas le dernier élément :
 * l'appelant n'a pas à garantir le tri). Un `t` non fini ne peut pas
 * appartenir à une fenêtre bornée ; `tout` rend tout, tel quel.
 */
export function selectPeriodRecords<T extends { t: number }>(
  records: readonly T[], selection: PeriodSelection,
): T[] {
  if (selection.kind === 'preset' && selection.id === 'tout') return [...records];
  let anchorT: number | null = null;
  if (selection.kind === 'preset') {
    for (const record of records) {
      if (Number.isFinite(record.t) && (anchorT === null || record.t > anchorT)) {
        anchorT = record.t;
      }
    }
    if (anchorT === null) return [];
  }
  const { from, to } = resolvePeriodBounds(selection, anchorT);
  return records.filter((record) => Number.isFinite(record.t)
    && (from === null || record.t >= from)
    && (to === null || record.t <= to));
}

/** Plage temporelle couverte par des relevés, `null` si aucun `t` fini. */
export function recordsTimeRange(
  records: readonly { t: number }[],
): { from: number; to: number } | null {
  let from: number | null = null;
  let to: number | null = null;
  for (const record of records) {
    if (!Number.isFinite(record.t)) continue;
    if (from === null || record.t < from) from = record.t;
    if (to === null || record.t > to) to = record.t;
  }
  return from === null || to === null ? null : { from, to };
}

const DATE_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Début du jour civil local `AAAA-MM-JJ`, `null` si date invalide/inexistante. */
function localDayStart(value: string): { start: number; nextDayStart: number } | null {
  const match = DATE_INPUT_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  // Rejette 2026-02-31 & co, que Date décalerait silencieusement.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1
    || date.getDate() !== day) return null;
  const next = new Date(year, month - 1, day + 1);
  return { start: date.getTime(), nextDayStart: next.getTime() };
}

/**
 * Sélection custom depuis deux valeurs `<input type="date">`
 * (`AAAA-MM-JJ`) : jours civils locaux inclusifs, de 00:00:00.000 du
 * premier jour à 23:59:59.999 du dernier (via début du jour suivant
 * moins 1 ms, correct les jours de 23 h / 25 h). Dates inversées
 * tolérées (échange des jours). `null` si une date est vide, mal
 * formée ou inexistante : à l'UI de garder le brouillon et de signaler.
 */
export function customPeriodFromDateInputs(
  fromDate: string, toDate: string,
): PeriodSelection | null {
  const first = localDayStart(fromDate);
  const second = localDayStart(toDate);
  if (!first || !second) return null;
  const [earlier, later] = first.start <= second.start ? [first, second] : [second, first];
  return { kind: 'custom', from: earlier.start, to: later.nextDayStart - 1 };
}

/** Valeur `AAAA-MM-JJ` (jour civil local) pour `<input type="date">`, `''` si non fini. */
export function dateInputValue(t: number): string {
  if (!Number.isFinite(t)) return '';
  const date = new Date(t);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Libellé court fr-FR, compatible avec l'affichage historique
 * (`24h`, `7j`, …, `tout`) ; custom : `du 01/12/2026 au 13/12/2026`
 * (un seul jour : `le 13/12/2026`).
 */
export function periodLabel(selection: PeriodSelection): string {
  if (selection.kind === 'preset') return selection.id;
  const normalized = customPeriod(selection.from, selection.to);
  if (normalized.kind !== 'custom') return 'personnalisée';
  const format = (t: number): string => new Date(t).toLocaleDateString('fr-FR');
  const from = format(normalized.from);
  const to = format(normalized.to);
  return from === to ? `le ${from}` : `du ${from} au ${to}`;
}
