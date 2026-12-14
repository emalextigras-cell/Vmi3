/**
 * Analyses hygrométrique, temporelle, fonctionnement, énergie, hebdomadaire.
 * Reprises de Vmi2 après audit (voir docs/inventaire-ecart-vmi2-vmi3.md) :
 * - interpolation ΔHA bornée à 2 h, trous jamais extrapolés ;
 * - médiane des médianes journalières, jours communs pour comparer ;
 * - seuil ΔHA ±1 g/m³ de l'ordre de l'incertitude des sondes : verdicts en
 *   « potentiel », incertitude affichée ;
 * - regroupement par « mode brut », jamais « vitesse manuelle » ;
 * - énergie = estimation étiquetée, préchauffage exclu, jamais un total.
 */
import { usableValue, type PreparedRow } from './quality';
import { median, medianOfNullable } from './statistics';

export const DELTA_HA_THRESHOLD = 1; // g/m³, heuristique ~ incertitude sondes
const MAX_GAP_MS = 2 * 3_600_000;

export interface PeriodAnalysis {
  dryingMs: number;
  humidifyingMs: number;
  neutralMs: number;
  gapMs: number;
  observedMs: number;
  medianDeltaHa: number | null;
  medianSalonRh: number | null;
  medianSalonTemp: number | null;
  medianIncomingTemp: number | null;
  medianDewOut: number | null;
  pairs: number;
  days: number;
  coverage: 'faible' | 'modérée' | 'élevée';
  verdict: string;
}

/** Durées par régime via interpolation linéaire de ΔHA entre relevés. */
export function analyzePeriods(rows: PreparedRow[]): PeriodAnalysis {
  const usable = rows.filter((r) => r.psychro.deltaHa !== null);
  let drying = 0;
  let humidifying = 0;
  let neutral = 0;
  let gap = 0;
  for (let i = 1; i < usable.length; i++) {
    const a = usable[i - 1]!;
    const b = usable[i]!;
    const dt = b.record.t - a.record.t;
    if (dt <= 0) continue;
    if (dt > MAX_GAP_MS) { gap += dt; continue; }
    const va = a.psychro.deltaHa!;
    const vb = b.psychro.deltaHa!;
    // Découpe du segment aux seuils ±1.
    const cuts = [0, 1];
    for (const threshold of [DELTA_HA_THRESHOLD, -DELTA_HA_THRESHOLD]) {
      if (va !== vb) {
        const f = (threshold - va) / (vb - va);
        if (f > 0 && f < 1) cuts.push(f);
      }
    }
    cuts.sort((x, y) => x - y);
    for (let c = 1; c < cuts.length; c++) {
      const mid = va + (vb - va) * ((cuts[c - 1]! + cuts[c]!) / 2);
      const span = dt * (cuts[c]! - cuts[c - 1]!);
      if (mid > DELTA_HA_THRESHOLD) drying += span;
      else if (mid < -DELTA_HA_THRESHOLD) humidifying += span;
      else neutral += span;
    }
  }
  const observed = drying + humidifying + neutral;
  const days = new Set(usable.map((r) => dayKey(r.record.t))).size;
  const medianDeltaHa = medianOfNullable(usable.map((r) => r.psychro.deltaHa));
  const coverageRatio = observed + gap > 0 ? observed / (observed + gap) : 0;
  const coverage: PeriodAnalysis['coverage'] =
    usable.length >= 60 && days >= 5 && coverageRatio >= 0.5 ? 'élevée'
      : usable.length >= 24 && days >= 2 ? 'modérée' : 'faible';
  let verdict = 'Données insuffisantes pour conclure (couverture faible).';
  if (coverage !== 'faible' && medianDeltaHa !== null && observed > 0) {
    const dryingShare = drying / observed;
    const humidifyingShare = humidifying / observed;
    if (medianDeltaHa > DELTA_HA_THRESHOLD && dryingShare >= 0.6) {
      verdict = 'Potentiel d’assèchement : l’air entrant est le plus souvent plus sec que l’air intérieur.';
    } else if (medianDeltaHa < -DELTA_HA_THRESHOLD && humidifyingShare >= 0.6) {
      verdict = 'Potentiel d’humidification : l’air entrant est le plus souvent plus humide que l’air intérieur.';
    } else {
      verdict = 'Régime mixte ou neutre : pas de dominance nette sur la période.';
    }
  }
  return {
    dryingMs: drying, humidifyingMs: humidifying, neutralMs: neutral, gapMs: gap,
    observedMs: observed, medianDeltaHa,
    // Médianes T/HR via usableValue (placeholders 20 °C/50 %, pics et
    // valeurs implausibles exclus), comme les graphiques ; les grandeurs
    // psychrométriques (ΔHA, rosée) sont déjà calculées sur valeurs
    // exploitables par prepareRows.
    medianSalonRh: medianOfNullable(rows.map((r) => usableValue(r, 'salonHumidity'))),
    medianSalonTemp: medianOfNullable(rows.map((r) => usableValue(r, 'salonTemp'))),
    medianIncomingTemp: medianOfNullable(rows.map((r) => usableValue(r, 'incomingTemp'))),
    medianDewOut: medianOfNullable(rows.map((r) => r.psychro.dewOut)),
    pairs: usable.length, days, coverage, verdict,
  };
}

export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface DailyMedian {
  day: string;
  count: number;
  salonRh: number | null;
  salonTemp: number | null;
  deltaHa: number | null;
  haIn: number | null;
  haOut: number | null;
}

export function dailyMedians(rows: PreparedRow[]): DailyMedian[] {
  const byDay = new Map<string, PreparedRow[]>();
  for (const row of rows) {
    const key = dayKey(row.record.t);
    const group = byDay.get(key) ?? [];
    group.push(row);
    byDay.set(key, group);
  }
  return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, group]) => ({
    day,
    count: group.length,
    salonRh: medianOfNullable(group.map((r) => usableValue(r, 'salonHumidity'))),
    salonTemp: medianOfNullable(group.map((r) => usableValue(r, 'salonTemp'))),
    deltaHa: medianOfNullable(group.map((r) => r.psychro.deltaHa)),
    haIn: medianOfNullable(group.map((r) => r.psychro.haIn)),
    haOut: medianOfNullable(group.map((r) => r.psychro.haOut)),
  }));
}

export interface HourlyProfile {
  hour: number;
  count: number;
  deltaHa: number | null;
  salonRh: number | null;
}

export function hourlyProfile(rows: PreparedRow[]): HourlyProfile[] {
  // Un seul passage (audit : O(24n) -> O(n), imports volumineux).
  const groups: PreparedRow[][] = Array.from({ length: 24 }, () => []);
  for (const row of rows) groups[new Date(row.record.t).getHours()]!.push(row);
  return groups.map((group, hour) => ({
    hour,
    count: group.length,
    deltaHa: medianOfNullable(group.map((r) => r.psychro.deltaHa)),
    salonRh: medianOfNullable(group.map((r) => usableValue(r, 'salonHumidity'))),
  }));
}

export type DryingLevel = 'favorable' | 'neutral' | 'humidifying' | 'insufficient';

export interface DryingHour {
  hour: number;
  /** Relevés avec ΔHA exploitable à cette heure (placeholders exclus). */
  count: number;
  deltaHa: number | null;
  salonRh: number | null;
  level: DryingLevel;
}

export interface DryingWindow {
  /** Heure de début incluse, heure de fin exclue (modulo 24). */
  startHour: number;
  endHour: number;
  /** Moyenne des médianes horaires ΔHA de la fenêtre (g/m³). */
  meanDeltaHa: number;
}

export interface DryingHours {
  hours: DryingHour[];
  best: DryingWindow | null;
  worst: DryingWindow | null;
  usableReadings: number;
  days: number;
}

/** Relevés exploitables minimum par heure pour la classer. */
const DRYING_MIN_READINGS_PER_HOUR = 3;
/** Longueur des fenêtres comparées : assez longue pour guider un boost,
 * assez courte pour rester une « plage d'heures » actionnable. */
const DRYING_WINDOW_HOURS = 4;

/**
 * Heures favorables à l'assèchement : médiane ΔHA par heure du jour sur
 * relevés valides uniquement (ΔHA est calculé par prepareRows sur valeurs
 * exploitables, placeholders/pics exclus), classée au seuil ±1 g/m³
 * (heuristique ~ incertitude des sondes). Fenêtres glissantes de 4 h
 * (circulaires) comparées sur la moyenne de leurs médianes horaires ;
 * une fenêtre n'est retenue que si chacune de ses heures compte au
 * moins DRYING_MIN_READINGS_PER_HOUR relevés exploitables. Descriptif,
 * jamais causal : météo et occupation ne sont pas neutralisées.
 */
export function dryingHours(rows: PreparedRow[]): DryingHours {
  const profile = hourlyProfile(rows);
  const counts = new Array<number>(24).fill(0);
  const days = new Set<string>();
  let usableReadings = 0;
  for (const row of rows) {
    if (row.psychro.deltaHa === null) continue;
    counts[new Date(row.record.t).getHours()]!++;
    days.add(dayKey(row.record.t));
    usableReadings++;
  }
  const hours: DryingHour[] = profile.map((slot) => {
    const count = counts[slot.hour]!;
    const deltaHa = count >= DRYING_MIN_READINGS_PER_HOUR ? slot.deltaHa : null;
    const level: DryingLevel = deltaHa === null ? 'insufficient'
      : deltaHa > DELTA_HA_THRESHOLD ? 'favorable'
        : deltaHa < -DELTA_HA_THRESHOLD ? 'humidifying' : 'neutral';
    return { hour: slot.hour, count, deltaHa, salonRh: slot.salonRh, level };
  });
  let best: DryingWindow | null = null;
  let worst: DryingWindow | null = null;
  for (let start = 0; start < 24; start++) {
    const window = Array.from(
      { length: DRYING_WINDOW_HOURS }, (_, i) => hours[(start + i) % 24]!);
    if (window.some((h) => h.deltaHa === null)) continue;
    const mean = window.reduce((sum, h) => sum + h.deltaHa!, 0) / DRYING_WINDOW_HOURS;
    const candidate: DryingWindow = {
      startHour: start, endHour: (start + DRYING_WINDOW_HOURS) % 24, meanDeltaHa: mean,
    };
    if (best === null || mean > best.meanDeltaHa) best = candidate;
    if (worst === null || mean < worst.meanDeltaHa) worst = candidate;
  }
  return { hours, best, worst, usableReadings, days: days.size };
}

export interface RapidChange {
  t: number;
  deltaHaPerHour: number;
}

/** Changements rapides normalisés en taux horaire, critère HA prioritaire
 * (correction de Vmi2 : un saut de HR peut venir de la température). */
export function rapidChanges(rows: PreparedRow[], thresholdPerHour = 3): RapidChange[] {
  const usable = rows.filter((r) => r.psychro.haIn !== null);
  const changes: RapidChange[] = [];
  for (let i = 1; i < usable.length; i++) {
    const a = usable[i - 1]!;
    const b = usable[i]!;
    const hours = (b.record.t - a.record.t) / 3_600_000;
    if (hours <= 0 || hours > 2) continue;
    const rate = (b.psychro.haIn! - a.psychro.haIn!) / hours;
    if (Math.abs(rate) >= thresholdPerHour) changes.push({ t: b.record.t, deltaHaPerHour: rate });
  }
  return changes;
}

export interface ModeSummary {
  mode: number;
  count: number;
  medianAirflow: number | null;
  medianRpm: number | null;
  medianSalonRh: number | null;
  medianIncomingTemp: number | null;
  medianDeltaHa: number | null;
  dryingShare: number | null;
}

/** Regroupement par mode brut (pas la vitesse manuelle). Observationnel :
 * météo et occupation non neutralisées. */
export function summarizeByMode(rows: PreparedRow[]): ModeSummary[] {
  const byMode = new Map<number, PreparedRow[]>();
  for (const row of rows) {
    if (row.record.mode === null) continue;
    const group = byMode.get(row.record.mode) ?? [];
    group.push(row);
    byMode.set(row.record.mode, group);
  }
  return [...byMode.entries()].sort(([a], [b]) => a - b).map(([mode, group]) => {
    const deltas = group.map((r) => r.psychro.deltaHa).filter((v): v is number => v !== null);
    return {
      mode,
      count: group.length,
      // Débit/rpm : mesures ventilateur sans exclusion qualité associée
      // (usableValue ne couvre que T/HR ; un placeholder signale les
      // sondes T/HR, pas le ventilateur) — valeurs brutes assumées.
      medianAirflow: medianOfNullable(group.map((r) => r.record.airflow)),
      medianRpm: medianOfNullable(group.map((r) => r.record.rpm)),
      medianSalonRh: medianOfNullable(group.map((r) => usableValue(r, 'salonHumidity'))),
      medianIncomingTemp: medianOfNullable(group.map((r) => usableValue(r, 'incomingTemp'))),
      medianDeltaHa: median(deltas),
      dryingShare: deltas.length
        ? deltas.filter((v) => v > DELTA_HA_THRESHOLD).length / deltas.length : null,
    };
  });
}

/** Points constructeur débit -> puissance ventilateur (Vmi2, TÜV).
 * Estimation seulement : pression d'installation inconnue, préchauffage
 * exclu, incohérence 99 W vs 169 W max moteur non résolue. */
const FAN_POINTS: [number, number][] = [[50, 4], [100, 11], [150, 24], [250, 55], [350, 99]];

export function fanPowerW(airflow: number): number | null {
  if (!Number.isFinite(airflow) || airflow < 50 || airflow > 350) return null;
  for (let i = 1; i < FAN_POINTS.length; i++) {
    const [x1, y1] = FAN_POINTS[i - 1]!;
    const [x2, y2] = FAN_POINTS[i]!;
    if (airflow <= x2) return y1 + ((y2 - y1) * (airflow - x1)) / (x2 - x1);
  }
  return null;
}

export interface EnergyEstimate {
  kwh: number;
  integratedHours: number;
  excludedIntervals: number;
}

/** Intégration trapézoïdale, intervalles ≤ 2 h, sans extrapolation. */
export function estimateFanEnergy(rows: PreparedRow[]): EnergyEstimate {
  const usable = rows.filter((r) => r.record.airflow !== null);
  let wh = 0;
  let hours = 0;
  let excluded = 0;
  for (let i = 1; i < usable.length; i++) {
    const a = usable[i - 1]!;
    const b = usable[i]!;
    const dtHours = (b.record.t - a.record.t) / 3_600_000;
    const pa = fanPowerW(a.record.airflow!);
    const pb = fanPowerW(b.record.airflow!);
    if (dtHours <= 0 || dtHours > 2 || pa === null || pb === null) { excluded++; continue; }
    wh += ((pa + pb) / 2) * dtHours;
    hours += dtHours;
  }
  return { kwh: wh / 1000, integratedHours: hours, excludedIntervals: excluded };
}

export interface WeeklyDiagnostic {
  current: DailyMedian[];
  previous: DailyMedian[];
  deltaHaChange: number | null;
  statement: string;
}

/** Jours exploitables minimum par fenêtre pour comparer : en dessous de
 * 3 médianes journalières sur 7, un jour isolé domine la « médiane des
 * médianes » et la comparaison n'a pas de sens. */
const WEEKLY_MIN_DAYS = 3;
/** Relevés avec ΔHA exploitable minimum pour qu'un jour compte : un jour
 * de placeholders (ΔHA null) ou quasi vide ne doit pas peser autant
 * qu'un jour complet. */
const WEEKLY_MIN_READINGS_PER_DAY = 3;

/**
 * Tendance hebdomadaire sur fenêtres CALENDAIRES ancrées sur le jour du
 * dernier relevé : 7 derniers jours (J-6 → J) contre les 7 jours qui les
 * précèdent (J-13 → J-7). Jamais « les 14 derniers jours ayant des
 * données » : un trou de plusieurs semaines ne doit pas faire comparer
 * septembre à décembre. Si une fenêtre compte moins de
 * WEEKLY_MIN_DAYS jours exploitables, pas de comparaison :
 * deltaHaChange = null et le message dit les effectifs.
 */
export function weeklyDiagnostic(rows: PreparedRow[]): WeeklyDiagnostic {
  const usablePerDay = new Map<string, number>();
  let lastT = -Infinity;
  for (const row of rows) {
    if (row.record.t > lastT) lastT = row.record.t;
    if (row.psychro.deltaHa !== null) {
      const key = dayKey(row.record.t);
      usablePerDay.set(key, (usablePerDay.get(key) ?? 0) + 1);
    }
  }
  const exploitable = dailyMedians(rows).filter(
    (d) => d.deltaHa !== null
      && (usablePerDay.get(d.day) ?? 0) >= WEEKLY_MIN_READINGS_PER_DAY);
  let current: DailyMedian[] = [];
  let previous: DailyMedian[] = [];
  if (Number.isFinite(lastT)) {
    const anchor = new Date(lastT);
    const dayAt = (offset: number): string => dayKey(new Date(
      anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + offset).getTime());
    const currentStart = dayAt(-6);
    const currentEnd = dayAt(0);
    const previousStart = dayAt(-13);
    const previousEnd = dayAt(-7);
    current = exploitable.filter((d) => d.day >= currentStart && d.day <= currentEnd);
    previous = exploitable.filter((d) => d.day >= previousStart && d.day <= previousEnd);
  }
  const enough = current.length >= WEEKLY_MIN_DAYS && previous.length >= WEEKLY_MIN_DAYS;
  const currentMedian = medianOfNullable(current.map((d) => d.deltaHa));
  const previousMedian = medianOfNullable(previous.map((d) => d.deltaHa));
  const change = enough && currentMedian !== null && previousMedian !== null
    ? currentMedian - previousMedian : null;
  let statement = 'Pas assez de jours exploitables pour comparer les deux semaines '
    + `(7 derniers jours : ${current.length} j, 7 jours précédents : ${previous.length} j ; `
    + `minimum ${WEEKLY_MIN_DAYS} j exploitables par fenêtre).`;
  if (change !== null) {
    statement = Math.abs(change) < 0.8
      ? 'ΔHA médian stable d’une semaine à l’autre (écart < 0,8 g/m³, de l’ordre de l’incertitude des sondes).'
      : change > 0
        ? 'ΔHA médian en hausse : l’air entrant a été relativement plus sec cette semaine. Constat descriptif, pas causal.'
        : 'ΔHA médian en baisse : l’air entrant a été relativement plus humide cette semaine. Constat descriptif, pas causal.';
  }
  return { current, previous, deltaHaChange: change, statement };
}
