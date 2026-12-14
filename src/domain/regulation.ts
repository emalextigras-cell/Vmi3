/**
 * Surveillance de l'algorithme VMI et programme journalier d'essais de
 * mode (demande Alexis 14/12/2026). Conseil seulement : aucune écriture
 * VMI, aucun changement automatique, Alexis change les modes à la main.
 *
 * Faits établis sur ses données : le mode est un régime de régulation,
 * la VMI choisit un palier de vitesse interne 1-5 (mode 1 : palier
 * habituel vitesse 3 / 121 m³/h, 94,5 % du temps ; mode 2 : 151),
 * 116 transitions, Event 1 marque 65/65 transitions (association
 * constatée, signification non documentée). Baisse de débit par air
 * doux saturé : supposée, jamais présentée comme établie.
 *
 * Programme : pour chaque heure des prochaines 24-48 h, mode conseillé
 * 1/2/3 selon l'écart d'humidité absolue attendu (ΔHA = HA salon
 * récente − HA extérieur prévu), la température extérieure prévue
 * (Open-Meteo, Saint-Saud-Lacoussière) ou, sans réseau, le profil
 * historique par heure (dit explicitement). Garde-fous stricts :
 * jamais de montée de mode si extérieur sous le seuil froid, salon
 * trop froid, HR salon déjà haute, ou air entrant saturé défavorable.
 * Tous les seuils sont des heuristiques étiquetées et réglables.
 */
import { usableValue, type PreparedRow } from './quality';
import type { VmiRecord } from './records';
import { absoluteHumidity } from './psychrometry';
import { medianOfNullable } from './statistics';
import { DELTA_HA_THRESHOLD } from './analysis';

// --- Exclusion réversible des relevés mal datés ---------------------------

export interface AnalysisFloor {
  enabled: boolean;
  /** Jour civil local AAAA-MM-JJ : relevés antérieurs exclus des analyses. */
  date: string;
}

/** Défaut proposé : début de la période fiable constatée chez Alexis
 * (avant le 11/10/2026, journées mal datées par l'horloge de l'époque).
 * Visible et réversible dans Analyses, données jamais détruites. */
export const DEFAULT_ANALYSIS_FLOOR: AnalysisFloor = { enabled: true, date: '2026-10-11' };

const FLOOR_KEY = 'vmi3-analysis-floor';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseAnalysisFloor(raw: string | null): AnalysisFloor {
  if (!raw) return { ...DEFAULT_ANALYSIS_FLOOR };
  try {
    const v = JSON.parse(raw) as Partial<AnalysisFloor>;
    if (typeof v.enabled === 'boolean' && typeof v.date === 'string' && DATE_RE.test(v.date)) {
      return { enabled: v.enabled, date: v.date };
    }
  } catch { /* repli défaut */ }
  return { ...DEFAULT_ANALYSIS_FLOOR };
}

export function loadAnalysisFloor(): AnalysisFloor {
  try {
    return parseAnalysisFloor(
      typeof localStorage !== 'undefined' ? localStorage.getItem(FLOOR_KEY) : null);
  } catch { return { ...DEFAULT_ANALYSIS_FLOOR }; }
}

export function saveAnalysisFloor(floor: AnalysisFloor): void {
  try { localStorage.setItem(FLOOR_KEY, JSON.stringify(floor)); } catch { /* affichage seul */ }
}

export interface FlooredRecords {
  kept: VmiRecord[];
  excludedCount: number;
}

/** Exclut des analyses (pas du stockage) les relevés avant le plancher. */
export function applyAnalysisFloor(
  records: readonly VmiRecord[], floor: AnalysisFloor,
): FlooredRecords {
  if (!floor.enabled || !DATE_RE.test(floor.date)) {
    return { kept: [...records], excludedCount: 0 };
  }
  const [y, m, d] = floor.date.split('-').map(Number);
  const start = new Date(y!, m! - 1, d!).getTime();
  const kept = records.filter((r) => r.t >= start);
  return { kept, excludedCount: records.length - kept.length };
}

// --- Résumé Régulation -----------------------------------------------------

export interface SpeedTier {
  speed: number;
  count: number;
  share: number;
  medianAirflow: number | null;
}

export interface ModeRegulation {
  mode: number;
  count: number;
  share: number;
  tiers: SpeedTier[];
  /** Débit moyen pondéré par le temps (intervalles plafonnés à 2 h). */
  weightedAirflow: number | null;
}

export interface TransitionConditions {
  count: number;
  salonRh: number | null;
  salonTemp: number | null;
  incomingTemp: number | null;
  deltaHa: number | null;
}

export interface RegulationSummary {
  modes: ModeRegulation[];
  transitions: number;
  up: TransitionConditions;
  down: TransitionConditions;
  /** Transitions marquées Event 1 (association constatée, sens non documenté). */
  event1Transitions: number;
  readings: number;
}

const MAX_WEIGHT_MS = 2 * 3_600_000;
const MAX_TRANSITION_GAP_MS = 3 * 3_600_000;

function conditions(rows: PreparedRow[]): TransitionConditions {
  return {
    count: rows.length,
    salonRh: medianOfNullable(rows.map((r) => usableValue(r, 'salonHumidity'))),
    salonTemp: medianOfNullable(rows.map((r) => usableValue(r, 'salonTemp'))),
    incomingTemp: medianOfNullable(rows.map((r) => usableValue(r, 'incomingTemp'))),
    deltaHa: medianOfNullable(rows.map((r) => r.psychro.deltaHa)),
  };
}

/**
 * Paliers de vitesse dans chaque mode, transitions dans le même mode
 * (vitesse ou débit change, trou ≤ 3 h) et conditions typiques des
 * montées/descentes. Descriptif : la logique interne de l'algorithme
 * n'est pas documentée, on observe ses choix et leurs conditions.
 */
export function regulationSummary(rows: PreparedRow[]): RegulationSummary {
  const sorted = [...rows].sort((a, b) => a.record.t - b.record.t);
  const withMode = sorted.filter((r) => r.record.mode !== null);
  const byMode = new Map<number, PreparedRow[]>();
  for (const row of withMode) {
    const group = byMode.get(row.record.mode!) ?? [];
    group.push(row);
    byMode.set(row.record.mode!, group);
  }
  const modes: ModeRegulation[] = [...byMode.entries()]
    .sort(([a], [b]) => a - b).map(([mode, group]) => {
      const bySpeed = new Map<number, PreparedRow[]>();
      for (const row of group) {
        if (row.record.speedCode === null) continue;
        const tier = bySpeed.get(row.record.speedCode) ?? [];
        tier.push(row);
        bySpeed.set(row.record.speedCode, tier);
      }
      let weightedSum = 0;
      let weightTotal = 0;
      group.forEach((row, i) => {
        if (row.record.airflow === null) return;
        const next = group[i + 1];
        const dt = next ? Math.min(next.record.t - row.record.t, MAX_WEIGHT_MS) : 3_600_000;
        if (dt <= 0) return;
        weightedSum += row.record.airflow * dt;
        weightTotal += dt;
      });
      return {
        mode,
        count: group.length,
        share: withMode.length ? group.length / withMode.length : 0,
        tiers: [...bySpeed.entries()].sort(([a], [b]) => a - b).map(([speed, tier]) => ({
          speed,
          count: tier.length,
          share: group.length ? tier.length / group.length : 0,
          medianAirflow: medianOfNullable(tier.map((r) => r.record.airflow)),
        })),
        weightedAirflow: weightTotal ? weightedSum / weightTotal : null,
      };
    });

  const upRows: PreparedRow[] = [];
  const downRows: PreparedRow[] = [];
  let event1 = 0;
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!.record;
    const b = sorted[i]!.record;
    if (a.mode === null || b.mode === null || a.mode !== b.mode) continue;
    if (b.t - a.t <= 0 || b.t - a.t > MAX_TRANSITION_GAP_MS) continue;
    const speedChanged = a.speedCode !== null && b.speedCode !== null
      && a.speedCode !== b.speedCode;
    const flowChanged = a.airflow !== null && b.airflow !== null && a.airflow !== b.airflow;
    if (!speedChanged && !flowChanged) continue;
    if (b.event === 1) event1++;
    const direction = flowChanged
      ? Math.sign(b.airflow! - a.airflow!)
      : Math.sign(b.speedCode! - a.speedCode!);
    if (direction > 0) upRows.push(sorted[i]!);
    else if (direction < 0) downRows.push(sorted[i]!);
  }
  return {
    modes,
    transitions: upRows.length + downRows.length,
    up: conditions(upRows),
    down: conditions(downRows),
    event1Transitions: event1,
    readings: withMode.length,
  };
}

// --- Météo Open-Meteo ------------------------------------------------------

/** Saint-Saud-Lacoussière (coordonnées de la commune). */
export const WEATHER_PLACE = { label: 'Saint-Saud-Lacoussière', latitude: 45.544, longitude: 0.82 };

export interface ForecastHour {
  t: number;
  tempC: number;
  rhPct: number;
}

export interface Forecast {
  hours: ForecastHour[];
  fetchedAt: number;
}

/** URL Open-Meteo : gratuit sans compte ; seules les coordonnées de la
 * commune sortent du téléphone, aucune donnée VMI. */
export function openMeteoUrl(): string {
  const params = new URLSearchParams({
    latitude: String(WEATHER_PLACE.latitude),
    longitude: String(WEATHER_PLACE.longitude),
    hourly: 'temperature_2m,relative_humidity_2m',
    timezone: 'Europe/Paris',
    forecast_days: '3',
  });
  return `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
}

/** Parse la réponse Open-Meteo ; null si forme inattendue (repli propre). */
export function parseOpenMeteo(json: unknown, fetchedAt = Date.now()): Forecast | null {
  if (!json || typeof json !== 'object') return null;
  const hourly = (json as { hourly?: unknown }).hourly;
  if (!hourly || typeof hourly !== 'object') return null;
  const h = hourly as Record<string, unknown>;
  const times = h.time;
  const temps = h.temperature_2m;
  const rhs = h.relative_humidity_2m;
  if (!Array.isArray(times) || !Array.isArray(temps) || !Array.isArray(rhs)) return null;
  const hours: ForecastHour[] = [];
  for (let i = 0; i < times.length; i++) {
    const time = times[i];
    const temp = temps[i];
    const rh = rhs[i];
    if (typeof time !== 'string' || typeof temp !== 'number' || typeof rh !== 'number') continue;
    // Heure civile locale Europe/Paris sans fuseau dans la réponse :
    // interprétée dans le fuseau du téléphone (celui d'Alexis).
    const t = new Date(time).getTime();
    if (!Number.isFinite(t)) continue;
    hours.push({ t, tempC: temp, rhPct: rh });
  }
  return hours.length ? { hours, fetchedAt } : null;
}

/** Récupère les prévisions ; null sans réseau ou réponse invalide. */
export async function fetchForecast(
  fetchFn: typeof fetch = fetch,
): Promise<Forecast | null> {
  try {
    const response = await fetchFn(openMeteoUrl(), { cache: 'no-store' });
    if (!response.ok) return null;
    return parseOpenMeteo(await response.json());
  } catch {
    return null;
  }
}

// --- Programme journalier modes 1/2/3 --------------------------------------

export interface TrialThresholds {
  /** Aucune montée de mode sous cette température extérieure (°C). */
  minOutdoorTempC: number;
  /** Aucune montée si le salon est sous cette température (°C). */
  minSalonTempC: number;
  /** Aucune montée si l'HR salon dépasse déjà ce seuil (%). */
  maxSalonRhPct: number;
  /** Air entrant saturé défavorable au-delà de cette HR extérieure (%)
   * quand l'écart ΔHA attendu est faible. */
  maxIncomingRhPct: number;
  /** Mode 3 seulement si ΔHA attendu au-delà de ce seuil (g/m³). */
  mode3DeltaHa: number;
}

export const DEFAULT_THRESHOLDS: TrialThresholds = {
  minOutdoorTempC: 5,
  minSalonTempC: 18,
  maxSalonRhPct: 65,
  maxIncomingRhPct: 95,
  mode3DeltaHa: 2.5,
};

const THRESHOLDS_KEY = 'vmi3-trial-thresholds';

export function parseThresholds(raw: string | null): TrialThresholds {
  if (!raw) return { ...DEFAULT_THRESHOLDS };
  try {
    const v = JSON.parse(raw) as Partial<TrialThresholds>;
    const out = { ...DEFAULT_THRESHOLDS };
    for (const key of Object.keys(out) as (keyof TrialThresholds)[]) {
      if (typeof v[key] === 'number' && Number.isFinite(v[key])) out[key] = v[key]!;
    }
    return out;
  } catch { return { ...DEFAULT_THRESHOLDS }; }
}

export function loadThresholds(): TrialThresholds {
  try {
    return parseThresholds(
      typeof localStorage !== 'undefined' ? localStorage.getItem(THRESHOLDS_KEY) : null);
  } catch { return { ...DEFAULT_THRESHOLDS }; }
}

export function saveThresholds(thresholds: TrialThresholds): void {
  try { localStorage.setItem(THRESHOLDS_KEY, JSON.stringify(thresholds)); } catch { /* affichage */ }
}

export interface ProgrammeWindow {
  /** Début inclus, fin exclue (ms). */
  start: number;
  end: number;
  mode: 1 | 2 | 3;
  /** Pourquoi : conditions, ΔHA attendu, température. */
  reason: string;
  expectedDeltaHa: number | null;
  outdoorTempC: number | null;
  outdoorRhPct: number | null;
}

export interface DailyProgramme {
  windows: ProgrammeWindow[];
  /** 'meteo' : prévisions Open-Meteo ; 'historique' : profil par heure
   * de l'historique seul (sans réseau), dit explicitement dans l'UI. */
  source: 'meteo' | 'historique';
  /** Garde-fous qui bloquent toute montée de mode en ce moment. */
  blockers: string[];
  salonTempC: number | null;
  salonRhPct: number | null;
}

interface HourInput {
  t: number;
  outdoorTempC: number | null;
  outdoorRhPct: number | null;
  /** ΔHA attendu pour cette heure (g/m³), null si inconnu. */
  expectedDeltaHa: number | null;
}

const fmtFr = (v: number, digits = 0): string => v.toFixed(digits).replace('.', ',');

/**
 * Mode conseillé pour une heure. Garde-fous d'abord : extérieur froid,
 * salon froid, HR salon haute, air saturé à faible écart → mode 1
 * (jamais de montée). Sinon ΔHA attendu fort → mode 3, favorable →
 * mode 2, neutre/humidifiant → mode 1. Heuristiques étiquetées.
 */
function adviseHour(
  hour: HourInput, salonTempC: number | null, salonRhPct: number | null,
  thresholds: TrialThresholds,
): { mode: 1 | 2 | 3; reason: string } {
  const delta = hour.expectedDeltaHa;
  const deltaText = delta === null ? 'écart ΔHA inconnu'
    : `ΔHA attendu ${delta >= 0 ? '+' : ''}${fmtFr(delta, 1)} g/m³`;
  const tempText = hour.outdoorTempC === null ? 'température extérieure inconnue'
    : `extérieur ${fmtFr(hour.outdoorTempC)} °C`;
  if (hour.outdoorTempC !== null && hour.outdoorTempC < thresholds.minOutdoorTempC) {
    return { mode: 1, reason: `${tempText}, sous le seuil froid de ${fmtFr(thresholds.minOutdoorTempC)} °C : monter le débit refroidirait la maison (${deltaText}).` };
  }
  if (salonTempC !== null && salonTempC < thresholds.minSalonTempC) {
    return { mode: 1, reason: `salon à ${fmtFr(salonTempC, 1)} °C, sous le seuil de ${fmtFr(thresholds.minSalonTempC)} °C : pas de montée tant que la maison n'est pas assez chaude (${tempText}, ${deltaText}).` };
  }
  if (salonRhPct !== null && salonRhPct > thresholds.maxSalonRhPct) {
    return { mode: 1, reason: `HR salon déjà haute (${fmtFr(salonRhPct)} %, seuil ${fmtFr(thresholds.maxSalonRhPct)} %) : pas d'essai de montée, laisser la régulation travailler (${tempText}, ${deltaText}).` };
  }
  if (hour.outdoorRhPct !== null && hour.outdoorRhPct >= thresholds.maxIncomingRhPct
    && (delta === null || delta <= DELTA_HA_THRESHOLD)) {
    return { mode: 1, reason: `air entrant saturé (${fmtFr(hour.outdoorRhPct)} % HR) et écart faible : ventiler fort n'assécherait rien (${tempText}, ${deltaText}).` };
  }
  if (delta !== null && delta > thresholds.mode3DeltaHa) {
    return { mode: 3, reason: `air entrant nettement plus sec, ${deltaText}, ${tempText} : fenêtre d'essai mode 3 pour évacuer l'humidité, bornée à cette plage.` };
  }
  if (delta !== null && delta > DELTA_HA_THRESHOLD) {
    return { mode: 2, reason: `conditions favorables à l'assèchement, ${deltaText}, ${tempText} : fenêtre d'essai mode 2.` };
  }
  return { mode: 1, reason: `écart faible ou défavorable, ${deltaText}, ${tempText} : rester en mode 1, monter le débit sécherait peu.` };
}

/**
 * Programme des prochaines 24 h à partir de l'heure courante, fenêtres
 * fusionnées par mode et raison. Avec prévisions : ΔHA attendu =
 * HA salon récente (médiane 6 h) − HA extérieur prévu. Sans prévisions
 * (repli) : ΔHA et températures du profil historique par heure.
 */
export function dailyProgramme(
  rows: PreparedRow[], forecast: Forecast | null,
  thresholds: TrialThresholds = DEFAULT_THRESHOLDS, now = Date.now(),
): DailyProgramme {
  const sorted = [...rows].sort((a, b) => a.record.t - b.record.t);
  const recent = sorted.filter((r) => r.record.t >= now - 6 * 3_600_000);
  const basis = recent.length >= 2 ? recent : sorted.slice(-6);
  const salonTempC = medianOfNullable(basis.map((r) => usableValue(r, 'salonTemp')));
  const salonRhPct = medianOfNullable(basis.map((r) => usableValue(r, 'salonHumidity')));
  const salonHa = medianOfNullable(basis.map((r) => r.psychro.haIn));

  const blockers: string[] = [];
  if (salonTempC !== null && salonTempC < thresholds.minSalonTempC) {
    blockers.push(`salon à ${fmtFr(salonTempC, 1)} °C (seuil ${fmtFr(thresholds.minSalonTempC)} °C)`);
  }
  if (salonRhPct !== null && salonRhPct > thresholds.maxSalonRhPct) {
    blockers.push(`HR salon à ${fmtFr(salonRhPct)} % (seuil ${fmtFr(thresholds.maxSalonRhPct)} %)`);
  }

  const startHour = new Date(now);
  startHour.setMinutes(0, 0, 0);
  const hours: HourInput[] = [];
  let source: DailyProgramme['source'] = 'historique';
  if (forecast) {
    const upcoming = forecast.hours
      .filter((h) => h.t >= startHour.getTime() && h.t < startHour.getTime() + 24 * 3_600_000)
      .sort((a, b) => a.t - b.t);
    if (upcoming.length >= 12) {
      source = 'meteo';
      for (const h of upcoming) {
        const outHa = absoluteHumidity(h.tempC, h.rhPct);
        hours.push({
          t: h.t, outdoorTempC: h.tempC, outdoorRhPct: h.rhPct,
          expectedDeltaHa: salonHa !== null && outHa !== null ? salonHa - outHa : null,
        });
      }
    }
  }
  if (source === 'historique') {
    // Profil historique par heure : médianes ΔHA, T et HR entrant.
    for (let i = 0; i < 24; i++) {
      const t = startHour.getTime() + i * 3_600_000;
      const hourOfDay = new Date(t).getHours();
      const sameHour = sorted.filter((r) => new Date(r.record.t).getHours() === hourOfDay);
      hours.push({
        t,
        outdoorTempC: medianOfNullable(sameHour.map((r) => usableValue(r, 'incomingTemp'))),
        outdoorRhPct: medianOfNullable(sameHour.map((r) => usableValue(r, 'incomingHumidity'))),
        expectedDeltaHa: medianOfNullable(sameHour.map((r) => r.psychro.deltaHa)),
      });
    }
  }

  const windows: ProgrammeWindow[] = [];
  for (const hour of hours) {
    const advice = adviseHour(hour, salonTempC, salonRhPct, thresholds);
    const last = windows[windows.length - 1];
    if (last && last.mode === advice.mode && last.end === hour.t) {
      last.end = hour.t + 3_600_000;
      // Garde les extrêmes lisibles : ΔHA moyen de la fenêtre.
      if (hour.expectedDeltaHa !== null) {
        last.expectedDeltaHa = last.expectedDeltaHa === null
          ? hour.expectedDeltaHa
          : (last.expectedDeltaHa + hour.expectedDeltaHa) / 2;
      }
      if (hour.outdoorTempC !== null) {
        last.outdoorTempC = last.outdoorTempC === null
          ? hour.outdoorTempC
          : (last.outdoorTempC + hour.outdoorTempC) / 2;
      }
      if (hour.outdoorRhPct !== null) {
        last.outdoorRhPct = last.outdoorRhPct === null
          ? hour.outdoorRhPct
          : (last.outdoorRhPct + hour.outdoorRhPct) / 2;
      }
    } else {
      windows.push({
        start: hour.t, end: hour.t + 3_600_000, mode: advice.mode,
        reason: advice.reason, expectedDeltaHa: hour.expectedDeltaHa,
        outdoorTempC: hour.outdoorTempC, outdoorRhPct: hour.outdoorRhPct,
      });
    }
  }
  // Raisons régénérées sur les moyennes de fenêtre pour rester justes.
  for (const window of windows) {
    window.reason = adviseHour(
      { t: window.start, outdoorTempC: window.outdoorTempC, outdoorRhPct: window.outdoorRhPct, expectedDeltaHa: window.expectedDeltaHa },
      salonTempC, salonRhPct, thresholds).reason;
    if (window.mode !== 1 && window.end - window.start > 4 * 3_600_000) {
      window.reason += ' Essai à borner à 4 h maximum, puis revenir au mode habituel et comparer.';
    }
  }
  return { windows, source, blockers, salonTempC, salonRhPct };
}

// --- Suivi d'essai avant/après ---------------------------------------------

export interface ModeTrial {
  startedAt: number;
  /** Fin prévue (ms), essai borné. */
  plannedEnd: number;
  mode: 1 | 2 | 3;
  baseline: { salonRh: number | null; salonTemp: number | null; deltaHa: number | null };
}

const TRIAL_KEY = 'vmi3-mode-trial';

export function loadTrial(): ModeTrial | null {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(TRIAL_KEY) : null;
    if (!raw) return null;
    const v = JSON.parse(raw) as ModeTrial;
    return typeof v.startedAt === 'number' && typeof v.plannedEnd === 'number'
      && (v.mode === 1 || v.mode === 2 || v.mode === 3) ? v : null;
  } catch { return null; }
}

export function saveTrial(trial: ModeTrial | null): void {
  try {
    if (trial) localStorage.setItem(TRIAL_KEY, JSON.stringify(trial));
    else localStorage.removeItem(TRIAL_KEY);
  } catch { /* affichage seul */ }
}

/** Démarre le suivi (marquage seulement : Alexis change le mode à la main). */
export function startTrial(
  rows: PreparedRow[], mode: 1 | 2 | 3, durationHours: number, now = Date.now(),
): ModeTrial {
  const before = rows.filter((r) => r.record.t >= now - 6 * 3_600_000 && r.record.t <= now);
  const basis = before.length >= 2 ? before : [...rows].sort((a, b) => a.record.t - b.record.t).slice(-6);
  return {
    startedAt: now,
    plannedEnd: now + Math.min(Math.max(durationHours, 1), 8) * 3_600_000,
    mode,
    baseline: {
      salonRh: medianOfNullable(basis.map((r) => usableValue(r, 'salonHumidity'))),
      salonTemp: medianOfNullable(basis.map((r) => usableValue(r, 'salonTemp'))),
      deltaHa: medianOfNullable(basis.map((r) => r.psychro.deltaHa)),
    },
  };
}

export interface TrialEvaluation {
  during: { salonRh: number | null; salonTemp: number | null; deltaHa: number | null; readings: number };
  /** Alerte d'arrêt : seuil salon dépassé au dernier relevé. */
  stopAlert: string | null;
  finished: boolean;
}

/** Compare pendant/après à la référence d'avant ; alerte d'arrêt si le
 * salon passe sous le seuil froid ou l'HR au-dessus du seuil haut. */
export function evaluateTrial(
  rows: PreparedRow[], trial: ModeTrial,
  thresholds: TrialThresholds = DEFAULT_THRESHOLDS, now = Date.now(),
): TrialEvaluation {
  const duringRows = rows.filter((r) => r.record.t >= trial.startedAt);
  const latest = [...rows].sort((a, b) => a.record.t - b.record.t).at(-1);
  let stopAlert: string | null = null;
  if (latest) {
    const temp = usableValue(latest, 'salonTemp');
    const rh = usableValue(latest, 'salonHumidity');
    if (temp !== null && temp < thresholds.minSalonTempC) {
      stopAlert = `salon à ${fmtFr(temp, 1)} °C, sous le seuil de ${fmtFr(thresholds.minSalonTempC)} °C : arrêter l’essai et revenir au mode habituel.`;
    } else if (rh !== null && rh > thresholds.maxSalonRhPct) {
      stopAlert = `HR salon à ${fmtFr(rh)} %, au-dessus du seuil de ${fmtFr(thresholds.maxSalonRhPct)} % : arrêter l’essai et revenir au mode habituel.`;
    }
  }
  return {
    during: {
      salonRh: medianOfNullable(duringRows.map((r) => usableValue(r, 'salonHumidity'))),
      salonTemp: medianOfNullable(duringRows.map((r) => usableValue(r, 'salonTemp'))),
      deltaHa: medianOfNullable(duringRows.map((r) => r.psychro.deltaHa)),
      readings: duringRows.length,
    },
    stopAlert,
    finished: now >= trial.plannedEnd,
  };
}
