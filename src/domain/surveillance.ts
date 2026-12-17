/**
 * Surveillance : alertes sur codes inhabituels et tendance santé moteur.
 * Principe : signaler un changement par rapport à l'historique local,
 * jamais interpréter la signification d'un code non documenté.
 */
import type { PreparedRow } from './quality';
import type { VmiRecord } from './records';

export interface CodeAlert {
  field: string;
  label: string;
  /** Valeur habituelle (mode) ou 0 pour Panne. */
  usual: number;
  current: number;
  /** Premier relevé de l'écart en cours. */
  since: number;
  severity: 'failure' | 'change';
}

const WATCHED: { field: keyof VmiRecord; label: string }[] = [
  { field: 'seasonCode', label: 'Code Saison' },
  { field: 'systemStateCode', label: 'Code État système' },
  { field: 'event', label: 'Code Event' },
  { field: 'bypassPosition', label: 'Position volet bypass' },
  { field: 'consRes', label: 'Cons Res' },
  { field: 'consHydroR', label: 'Cons HydroR' },
];

/** Minimum de relevés pour établir une valeur habituelle. */
export const MIN_BASELINE = 50;
/** Part minimale du mode pour parler de valeur habituelle. */
export const MIN_MODE_SHARE = 0.8;

function mode(values: number[]): { value: number; share: number } | null {
  if (values.length === 0) return null;
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = values[0]!; let bestCount = 0;
  for (const [v, c] of counts) if (c > bestCount) { best = v; bestCount = c; }
  return { value: best, share: bestCount / values.length };
}

/**
 * Alertes actives au dernier relevé porteur du champ :
 * - Panne non nul : toujours, même sans historique de référence ;
 * - autres codes : seulement si une valeur habituelle est établie
 *   (>= 50 relevés, mode >= 80 %) et que le dernier relevé s'en écarte.
 * Un écart ancien revenu à la normale n'alerte plus.
 */
export function codeAlerts(records: readonly VmiRecord[]): CodeAlert[] {
  const sorted = [...records].sort((a, b) => a.t - b.t);
  const alerts: CodeAlert[] = [];
  const failure = sorted.filter((r) => r.failureCode !== null);
  const lastFailure = failure[failure.length - 1];
  if (lastFailure && lastFailure.failureCode !== 0) {
    let since = lastFailure.t;
    for (let i = failure.length - 1; i >= 0; i--) {
      if (failure[i]!.failureCode === 0) break;
      since = failure[i]!.t;
    }
    alerts.push({
      field: 'failureCode', label: 'Code Panne', usual: 0,
      current: lastFailure.failureCode!, since, severity: 'failure',
    });
  }
  for (const { field, label } of WATCHED) {
    const present = sorted.filter((r) => typeof r[field] === 'number');
    if (present.length < MIN_BASELINE) continue;
    const m = mode(present.map((r) => r[field] as number));
    if (!m || m.share < MIN_MODE_SHARE) continue;
    const last = present[present.length - 1]!;
    const current = last[field] as number;
    if (current === m.value) continue;
    let since = last.t;
    for (let i = present.length - 1; i >= 0; i--) {
      if (present[i]![field] === m.value) break;
      since = present[i]!.t;
    }
    alerts.push({ field, label, usual: m.value, current, since, severity: 'change' });
  }
  return alerts;
}

export interface MotorTrend {
  airflow: number;
  count: number;
  days: number;
  /** Médianes première / seconde moitié de la période, à débit constant. */
  pwmFirst: number | null; pwmLast: number | null;
  rpmFirst: number | null; rpmLast: number | null;
  pressureFirst: number | null; pressureLast: number | null;
  /** Dérive relative seconde vs première moitié, % (null si non calculable). */
  pwmDriftPct: number | null;
  rpmDriftPct: number | null;
  pressureDriftPct: number | null;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function drift(first: number | null, last: number | null): number | null {
  return first !== null && last !== null && first !== 0
    ? ((last - first) / Math.abs(first)) * 100 : null;
}

/**
 * Tendance PWM / régime / pression au débit habituel (mode du débit),
 * placeholders exclus. Comparaison des médianes des deux moitiés
 * temporelles réelles (milieu de la période, pas moitié des relevés) :
 * robuste, lisible, un changement de filtre doit s'y voir en baisse.
 * Minimum 20 relevés au débit habituel et 10 de chaque côté, sinon null.
 */
export function motorTrend(rows: readonly PreparedRow[]): MotorTrend | null {
  const usable = rows.filter((r) => !r.placeholder && r.record.airflow !== null);
  const m = mode(usable.map((r) => r.record.airflow!));
  if (!m) return null;
  const atFlow = usable.filter((r) => r.record.airflow === m.value)
    .sort((a, b) => a.record.t - b.record.t);
  if (atFlow.length < 20) return null;
  const midpoint = (atFlow[0]!.record.t + atFlow[atFlow.length - 1]!.record.t) / 2;
  const first = atFlow.filter((r) => r.record.t <= midpoint);
  const last = atFlow.filter((r) => r.record.t > midpoint);
  if (first.length < 10 || last.length < 10) return null;
  const med = (part: PreparedRow[], f: 'pwm' | 'rpm' | 'motorPressure'): number | null =>
    median(part.map((r) => r.record[f]).filter((v): v is number => v !== null));
  const pwmFirst = med(first, 'pwm'); const pwmLast = med(last, 'pwm');
  const rpmFirst = med(first, 'rpm'); const rpmLast = med(last, 'rpm');
  const pressureFirst = med(first, 'motorPressure');
  const pressureLast = med(last, 'motorPressure');
  return {
    airflow: m.value, count: atFlow.length,
    days: (atFlow[atFlow.length - 1]!.record.t - atFlow[0]!.record.t) / 86_400_000,
    pwmFirst, pwmLast, rpmFirst, rpmLast, pressureFirst, pressureLast,
    pwmDriftPct: drift(pwmFirst, pwmLast),
    rpmDriftPct: drift(rpmFirst, rpmLast),
    pressureDriftPct: drift(pressureFirst, pressureLast),
  };
}
