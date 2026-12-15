/**
 * Réglages / état VMI pour l'Accueil : restauration des cartes que
 * l'ancien écran d'ouverture (onglet Direct) affichait, complétées par
 * les colonnes d'état de l'historique.
 *
 * Sources : trame d'état live si connecté ; déconnecté, la plus récente
 * entre la trame de la dernière session ('session') et le dernier relevé
 * historique porteur de valeurs d'état. Les deux sources ne portent pas
 * exactement les mêmes champs (le live connaît boost/surventilation/
 * préchauffage, l'historique connaît mode/consignes brutes/filtre %/
 * pression/régime/PWM) : les champs absents de la source retenue sont
 * null et ne sont pas affichés, jamais inventés.
 *
 * Sémantique honnête : le code mode et le code vitesse sont bruts (pas
 * la vitesse manuelle), le programme filtre est un décompte de jours
 * (pas un encrassement mesuré, indice brut sans verdict), et les
 * consignes/codes dont la signification n'est pas
 * documentée (Cons Res, Cons HydroR, Saison, État système, Panne) sont
 * étiquetés « brut, signification non documentée » dans l'UI.
 */
import type { VmiRecord } from './records';

export interface SettingsSnapshot {
  source: 'live' | 'session' | 'history';
  at: number;
  /** Débit théorique (live) ou champ Debit historique, m³/h. */
  airflowM3h: number | null;
  /** Renouvellement théorique vol/h (live, ou débit/volume historique). */
  airChangesPerHour: number | null;
  /** Code mode brut historique — pas la vitesse manuelle. */
  modeCode: number | null;
  /** Code vitesse brut (live rawSpeed ou colonne Vitesse historique). */
  speedCode: number | null;
  volumeM3: number | null;
  /** Compteur du programme filtre en jours (décompte programmé). */
  filterDays: number | null;
  /** Historique uniquement : indice brut du programme filtre, sans verdict. */
  filterIndexPct: number | null;
  operatingDays: number | null;
  boost: boolean | null;
  surventilation: boolean | null;
  holiday: boolean | null;
  vacationDays: number | null;
  fixedAirflow: boolean | null;
  /** Limite été live / Cons TMax historique, °C. */
  summerLimitC: number | null;
  preheatOn: boolean | null;
  preheatSetpointC: number | null;
  /** Historique uniquement, bruts non documentés. */
  consRes: number | null;
  consHydroR: number | null;
  seasonCode: number | null;
  systemStateCode: number | null;
  failureCode: number | null;
  motorPressure: number | null;
  rpm: number | null;
  pwmPerMille: number | null;
  consDp: number | null;
  preheatDutyPct: number | null;
  trmnC: number | null;
  assistantAttenuation: number | null;
  assistantAbsent: boolean | null;
  softwareVersion: string | null;
}

const EMPTY: Omit<SettingsSnapshot, 'source' | 'at'> = {
  airflowM3h: null, airChangesPerHour: null, modeCode: null, speedCode: null,
  volumeM3: null, filterDays: null, filterIndexPct: null, operatingDays: null,
  boost: null, surventilation: null, holiday: null, vacationDays: null,
  fixedAirflow: null, summerLimitC: null, preheatOn: null, preheatSetpointC: null,
  consRes: null, consHydroR: null, seasonCode: null, systemStateCode: null,
  failureCode: null, motorPressure: null, rpm: null, pwmPerMille: null,
  consDp: null, preheatDutyPct: null, trmnC: null,
  assistantAttenuation: null, assistantAbsent: null, softwareVersion: null,
};

/** Forme structurelle de la trame d'état live (évite un couplage
 * domain -> protocol ; la trame décodée la satisfait telle quelle). */
export interface LiveStateInput {
  airflowM3h: number; airChangesPerHour: number; rawSpeed: number;
  volume: number; filter: number; days: number;
  boost: boolean; surventilation: boolean; holiday: boolean;
  vacationDays: number; fixedAirflow: boolean; summerLimit: number;
  preheatOn: boolean; preheatSetpoint: number;
}

export interface LiveSettingsInput {
  connected: boolean;
  at: number | undefined;
  state: LiveStateInput | undefined;
}

function fromLive(
  at: number, state: LiveStateInput, source: 'live' | 'session',
): SettingsSnapshot {
  return {
    ...EMPTY, source, at,
    airflowM3h: state.airflowM3h,
    airChangesPerHour: state.airChangesPerHour,
    speedCode: state.rawSpeed,
    volumeM3: state.volume,
    filterDays: state.filter,
    operatingDays: state.days,
    boost: state.boost,
    surventilation: state.surventilation,
    holiday: state.holiday,
    vacationDays: state.vacationDays,
    fixedAirflow: state.fixedAirflow,
    summerLimitC: state.summerLimit,
    preheatOn: state.preheatOn,
    preheatSetpointC: state.preheatSetpoint,
  };
}

function fromRecord(record: VmiRecord): SettingsSnapshot | null {
  const hasState = [
    record.mode, record.speedCode, record.airflow, record.consTmax,
    record.filterIndexPct, record.rpm, record.motorPressure,
  ].some((v) => v !== null);
  if (!hasState) return null;
  return {
    ...EMPTY, source: 'history', at: record.t,
    airflowM3h: record.airflow,
    airChangesPerHour: record.airflow !== null && record.volume
      ? record.airflow / record.volume : null,
    modeCode: record.mode,
    speedCode: record.speedCode,
    volumeM3: record.volume,
    filterIndexPct: record.filterIndexPct,
    operatingDays: record.durationDays,
    summerLimitC: record.consTmax,
    consRes: record.consRes,
    consHydroR: record.consHydroR,
    seasonCode: record.seasonCode,
    systemStateCode: record.systemStateCode,
    failureCode: record.failureCode,
    filterDays: record.filterDays,
    motorPressure: record.motorPressure,
    rpm: record.rpm,
    pwmPerMille: record.pwm,
    consDp: record.consDp,
    preheatDutyPct: record.preheatDutyPct,
    trmnC: record.trmnC,
    assistantAttenuation: record.assistantAttenuation,
    assistantAbsent: record.assistantAbsent,
    softwareVersion: record.softwareVersion,
  };
}

/** Live prioritaire si connecté ; déconnecté, la plus récente entre la
 * dernière session et le dernier relevé d'état historique. */
export function latestSettings(
  records: readonly VmiRecord[], live: LiveSettingsInput,
): SettingsSnapshot | null {
  if (live.connected && live.state && live.at !== undefined) {
    return fromLive(live.at, live.state, 'live');
  }
  let history: SettingsSnapshot | null = null;
  for (let i = records.length - 1; i >= 0; i--) {
    history = fromRecord(records[i]!);
    if (history) break;
  }
  if (live.state && live.at !== undefined
    && (history === null || live.at > history.at)) {
    return fromLive(live.at, live.state, 'session');
  }
  return history;
}
