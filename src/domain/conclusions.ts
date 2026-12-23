/**
 * Conclusions en langage simple, affichées avant les chiffres
 * (demande Alexis 15/12/2026 : les textes techniques seuls le
 * perdaient). Module domaine pur, testable sans interface.
 */
import type { MotorTrend } from './surveillance';
import type { RegulationSummary } from './regulation';

/** Dérive (%) sous laquelle le moteur est dit stable (heuristique). */
export const MOTOR_STABLE_DRIFT_PCT = 2;

export function motorPlainConclusion(motor: MotorTrend): string {
  const drifts = [motor.pwmDriftPct, motor.rpmDriftPct, motor.pressureDriftPct]
    .filter((d): d is number => d !== null);
  if (drifts.length < 2) {
    return 'Pas assez d’indicateurs moteur comparables pour conclure sur la période.';
  }
  const worst = Math.max(...drifts.map((d) => Math.abs(d)));
  if (worst <= MOTOR_STABLE_DRIFT_PCT) {
    return 'Aucune dérive significative détectée sur les indicateurs moteur '
      + 'disponibles pendant la période : il ne force pas plus qu’au début '
      + 'pour pousser le même débit. Cela ne prouve pas à lui seul '
      + 'l’absence d’encrassement du filtre ou des gaines.';
  }
  const effortUp = (motor.pwmDriftPct ?? 0) > MOTOR_STABLE_DRIFT_PCT
    || (motor.rpmDriftPct ?? 0) > MOTOR_STABLE_DRIFT_PCT;
  if (effortUp) {
    return 'Le moteur force davantage qu’au début de la période pour le '
      + 'même débit : quelque chose résiste davantage, filtre en tête — '
      + 'à inspecter.';
  }
  return 'Le moteur force moins qu’au début de la période pour le même '
    + 'débit : résistance en baisse, par exemple après un changement '
    + 'de filtre efficace.';
}

export function transitionsPlainConclusion(
  regulation: RegulationSummary,
): string {
  const { up, down } = regulation;
  if (up.count === 0 || down.count === 0) {
    return 'Pas assez de montées et de descentes de palier sur la période '
      + 'pour voir à quelles conditions la VMI change de vitesse.';
  }
  const close = (a: number | null, b: number | null, tol: number): boolean =>
    a !== null && b !== null && Math.abs(a - b) <= tol;
  const similar = close(up.salonTemp, down.salonTemp, 1)
    && close(up.salonRh, down.salonRh, 5)
    && close(up.incomingTemp, down.incomingTemp, 2)
    && close(up.deltaHa, down.deltaHa, 0.5);
  if (similar) {
    return 'Montées et descentes de palier dans des conditions presque '
      + 'identiques : pas de seuil visible, on ne peut pas dire « elle '
      + 'monte quand l’humidité dépasse tel niveau ».';
  }
  return 'Montées et descentes de palier dans des conditions différentes : '
    + 'les chiffres ci-dessous montrent dans quel sens, sans prouver la '
    + 'règle interne de la VMI.';
}
