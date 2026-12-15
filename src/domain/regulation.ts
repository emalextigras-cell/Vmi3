/**
 * Surveillance de l'algorithme VMI et programme journalier d'essais de
 * mode (demande Alexis 14/12/2026). Conseil seulement : aucune écriture
 * VMI, aucun changement automatique, Alexis change les modes à la main.
 *
 * Faits établis sur ses données : le mode est un régime de régulation,
 * la VMI choisit un palier de vitesse interne 1-5 (mode 1 : palier
 * habituel vitesse 3 / 121 m³/h, 94,5 % des relevés ; mode 2 : 151),
 * 116 transitions, Event 1 marque 65/65 transitions (association
 * constatée, signification non documentée). Baisse de débit par air
 * doux saturé : supposée, jamais présentée comme établie.
 *
 * Programme : pour chaque heure des prochaines 24 h, mode conseillé
 * 1/2/3 en croisant température ET humidité. La température et
 * l'humidité du salon sont prévues par le profil horaire des 7
 * derniers jours (médiane par heure : signature indirecte des
 * chauffes du poêle, descriptif, pas un modèle thermique), l'air
 * extérieur par Open-Meteo (Saint-Saud-Lacoussière) ou, sans réseau,
 * le profil historique par heure (dit explicitement). ΔHA attendu =
 * HA salon prévue (profil) − HA extérieur prévu. Garde-fous croisés :
 * jamais de montée si extérieur froid, salon prévu froid, HR salon
 * haute, air entrant saturé à écart faible, ou nuit (22 h-6 h :
 * sommeil et salon qui refroidit, fenêtre non proposée par défaut
 * sauf en été, saison 0 ou salon chaud et air entrant nettement
 * plus frais : refroidissement nocturne bénéfique, étiqueté). Le verdict de démarrage, calculé par l'application sur
 * mesures fraîches quand Alexis est connecté, corrige la prévision
 * au moment de changer de mode : ce n'est pas à lui de vérifier.
 * Tous les seuils sont des heuristiques étiquetées et réglables.
 */
import { usableValue, type PreparedRow } from './quality';
import type { VmiRecord } from './records';
import { absoluteHumidity } from './psychrometry';
import { medianOfNullable } from './statistics';
import { DELTA_HA_THRESHOLD, summarizeByMode, type ModeSummary } from './analysis';

// --- Exclusion réversible des relevés mal datés ---------------------------

export interface AnalysisFloor {
  enabled: boolean;
  /** Jour civil local AAAA-MM-JJ : relevés antérieurs exclus des analyses. */
  date: string;
}

/**
 * Saison 0 n'est PAS exclue (correction 14/12/2026, données d'Alexis
 * vérifiées) : le bloc Saison 0 observé (106 relevés, compteur de
 * fonctionnement 159-162 j) est contigu entre deux blocs Saison 2,
 * avec bascule en journée quand l'air entrant monte (jusqu'à
 * 28,4 °C, mi-octobre 2026) et retour en Saison 2 quand il refroidit :
 * un épisode chaud réel, cohérent avec « été » documenté, pas des
 * essais d'usine. L'étiquette « essais d'usine » venait du drapeau
 * factoryTest de Vmi2, posé sur la seule date brute antérieure à
 * l'installation — or l'horloge fausse (2018) le déclenchait sur de
 * vraies journées. Aucun critère sûr ne distingue de vrais essais
 * d'usine par le code Saison ; le plancher de date ci-dessus reste le
 * seul filtre des journées mal datées / pré-installation, et l'été
 * réel ne sera pas écarté. L'ancien réglage stocké
 * `excludeFactorySeason` est ignoré à la lecture.
 */

/** Défaut proposé : début de la période fiable constatée chez Alexis
 * (avant le 11/10/2026, journées mal datées par l'horloge de l'époque).
 * Visible et réversible dans Analyses, données jamais détruites. */
export const DEFAULT_ANALYSIS_FLOOR: AnalysisFloor = {
  enabled: true, date: '2026-10-11',
};

const FLOOR_KEY = 'vmi3-analysis-floor';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseAnalysisFloor(raw: string | null): AnalysisFloor {
  if (!raw) return { ...DEFAULT_ANALYSIS_FLOOR };
  try {
    const v = JSON.parse(raw) as Partial<AnalysisFloor>;
    if (typeof v.enabled === 'boolean' && typeof v.date === 'string' && DATE_RE.test(v.date)) {
      // Ancien champ excludeFactorySeason éventuel : ignoré (voir ci-dessus).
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
  /** Exclus par le plancher de date. */
  excludedCount: number;
}

/** Exclut des analyses (pas du stockage) les relevés avant le plancher
 * de date. Réversible. Aucun code Saison n'est exclu (voir ci-dessus). */
export function applyAnalysisFloor(
  records: readonly VmiRecord[], floor: AnalysisFloor,
): FlooredRecords {
  let kept = [...records];
  let excludedCount = 0;
  if (floor.enabled && DATE_RE.test(floor.date)) {
    const [y, m, d] = floor.date.split('-').map(Number);
    const start = new Date(y!, m! - 1, d!).getTime();
    kept = kept.filter((r) => r.t >= start);
    excludedCount = records.length - kept.length;
  }
  return { kept, excludedCount };
}

// --- Résumé Régulation -----------------------------------------------------

export interface SpeedTier {
  speed: number;
  count: number;
  /** Part des relevés du mode (pas une part du temps). */
  share: number;
  medianAirflow: number | null;
}

export interface ModeRegulation {
  mode: number;
  count: number;
  /** Part des relevés avec mode (pas une part du temps). */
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
  // 19 °C : compromis choisi par Alexis le 15/12/2026 (18 laissait
  // démarrer l'essai du 14/12 à salon 18,0 °C et écart négatif ;
  // 20 bloquerait presque tout en intersaison humide, salon ~18 °C
  // en octobre). Défaut seulement : un réglage stocké par
  // l'utilisateur n'est jamais écrasé (parseThresholds fusionne).
  minSalonTempC: 19,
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

/** Débit nominal rapporté par la VMI selon mode + palier de vitesse,
 * table établie sur les relevés d'Alexis (97,8 % exacts, exceptions =
 * transitions). Débit théorique constructeur, pas mesuré dans les
 * gaines. Mode 3 : jamais observé, débit inconnu, jamais extrapolé. */
export const NOMINAL_AIRFLOW: Record<number, Record<number, number>> = {
  1: { 1: 50, 2: 74, 3: 121, 4: 151, 5: 193 },
  2: { 1: 84, 2: 124, 3: 151, 4: 193, 5: 219 },
};

/** Débit nominal attendu au palier habituel (vitesse 3) d'un mode ;
 * null si jamais observé (mode 3 chez Alexis). */
export function nominalAirflow(mode: number, speed = 3): number | null {
  return NOMINAL_AIRFLOW[mode]?.[speed] ?? null;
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
  /** Débit nominal prévu au palier habituel ; null = inconnu (mode 3). */
  nominalAirflow: number | null;
  /** Renouvellement théorique (vol/h) si le volume est connu. */
  renewalPerHour: number | null;
  /** Température salon prévue (profil 7 j), moyenne de la fenêtre. */
  salonTempC: number | null;
  /** Conditions explicites de démarrage (fenêtres de montée). */
  startConditions: string | null;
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
  /** Relevés des 7 derniers jours ayant servi au profil horaire salon. */
  salonProfileReadings: number;
}

interface HourInput {
  t: number;
  outdoorTempC: number | null;
  outdoorRhPct: number | null;
  /** ΔHA attendu pour cette heure (g/m³), null si inconnu. */
  expectedDeltaHa: number | null;
  /** Salon prévu à cette heure (profil 7 j, repli récent). */
  salonTempC: number | null;
  salonRhPct: number | null;
  /** Nuit d'été autorisée (saison 0 ou refroidissement bénéfique). */
  summerNight: boolean;
}

// --- Profil horaire salon (7 derniers jours) -------------------------------

export interface SalonHourProfile {
  hour: number;
  count: number;
  tempC: number | null;
  rhPct: number | null;
  ha: number | null;
}

/**
 * Médianes salon par heure civile sur les 7 derniers jours (relevés
 * exploitables seulement, placeholders exclus). Repère indirectement
 * les chauffes du poêle : montée du matin, pic du soir, chute
 * nocturne. Descriptif : un jour d'absence ou de chauffe décalée
 * trompera la prévision, d'où le verdict sur mesures fraîches.
 */
export function salonHourlyProfile(
  rows: PreparedRow[], now = Date.now(),
): SalonHourProfile[] {
  const from = now - 7 * 24 * 3_600_000;
  const recent = rows.filter((r) => r.record.t >= from && r.record.t <= now);
  return Array.from({ length: 24 }, (_, hour) => {
    const same = recent.filter((r) => new Date(r.record.t).getHours() === hour);
    return {
      hour,
      count: same.length,
      tempC: medianOfNullable(same.map((r) => usableValue(r, 'salonTemp'))),
      rhPct: medianOfNullable(same.map((r) => usableValue(r, 'salonHumidity'))),
      ha: medianOfNullable(same.map((r) => r.psychro.haIn)),
    };
  });
}

/** Nuit : pas de fenêtre de montée proposée par défaut (22 h-6 h). */
export const isNightHour = (t: number): boolean => {
  const hour = new Date(t).getHours();
  return hour >= 22 || hour < 6;
};

const fmtFr = (v: number, digits = 0): string => v.toFixed(digits).replace('.', ',');

/**
 * Mode conseillé pour une heure. Garde-fous d'abord : extérieur froid,
 * salon froid, HR salon haute, air saturé à faible écart → mode 1
 * (jamais de montée). Sinon ΔHA attendu fort → mode 3, favorable →
 * mode 2, neutre/humidifiant → mode 1. Heuristiques étiquetées.
 */
function adviseHour(
  hour: HourInput, thresholds: TrialThresholds,
): { mode: 1 | 2 | 3; reason: string; category: string } {
  const salonTempC = hour.salonTempC;
  const salonRhPct = hour.salonRhPct;
  const delta = hour.expectedDeltaHa;
  const deltaText = delta === null ? 'écart ΔHA inconnu'
    : `ΔHA attendu ${delta >= 0 ? '+' : ''}${fmtFr(delta, 1)} g/m³`;
  const tempText = hour.outdoorTempC === null ? 'température extérieure inconnue'
    : `extérieur ${fmtFr(hour.outdoorTempC, 1)} °C`;
  if (isNightHour(hour.t) && !hour.summerNight) {
    return { mode: 1, category: 'nuit', reason: `nuit (22 h-6 h) : pas de fenêtre de montée proposée par défaut, sommeil et salon qui refroidit (${tempText}, ${deltaText}).` };
  }
  if (hour.outdoorTempC !== null && hour.outdoorTempC < thresholds.minOutdoorTempC) {
    return { mode: 1, category: 'froid-ext', reason: `${tempText}, sous le seuil froid de ${fmtFr(thresholds.minOutdoorTempC)} °C : monter le débit refroidirait la maison (${deltaText}).` };
  }
  if (salonTempC !== null && salonTempC < thresholds.minSalonTempC) {
    return { mode: 1, category: 'salon-froid', reason: `salon à ${fmtFr(salonTempC, 1)} °C, sous le seuil de ${fmtFr(thresholds.minSalonTempC)} °C : pas de montée tant que la maison n'est pas assez chaude (${tempText}, ${deltaText}).` };
  }
  if (salonRhPct !== null && salonRhPct > thresholds.maxSalonRhPct) {
    return { mode: 1, category: 'hr-haute', reason: `HR salon déjà haute (${fmtFr(salonRhPct)} %, seuil ${fmtFr(thresholds.maxSalonRhPct)} %) : pas d'essai de montée, laisser la régulation travailler (${tempText}, ${deltaText}).` };
  }
  if (hour.outdoorRhPct !== null && hour.outdoorRhPct >= thresholds.maxIncomingRhPct
    && (delta === null || delta <= DELTA_HA_THRESHOLD)) {
    return { mode: 1, category: 'sature', reason: `air entrant saturé (${fmtFr(hour.outdoorRhPct)} % HR) et écart faible : ventiler fort n'assécherait rien (${tempText}, ${deltaText}).` };
  }
  if (delta !== null && delta > thresholds.mode3DeltaHa) {
    return { mode: 3, category: 'mode3', reason: `${hour.summerNight && isNightHour(hour.t) ? 'nuit d’été, refroidissement nocturne : ' : ''}air entrant nettement plus sec, ${deltaText}, ${tempText} : fenêtre d'essai mode 3 pour évacuer l'humidité, bornée à cette plage.` };
  }
  if (delta !== null && delta > DELTA_HA_THRESHOLD) {
    return { mode: 2, category: 'mode2', reason: `${hour.summerNight && isNightHour(hour.t) ? 'nuit d’été, refroidissement nocturne : ' : ''}conditions favorables à l'assèchement, ${deltaText}, ${tempText} : fenêtre d'essai mode 2.` };
  }
  return { mode: 1, category: 'ecart-faible', reason: `écart faible ou défavorable, ${deltaText}, ${tempText} : rester en mode 1, monter le débit sécherait peu.` };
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
  const volume = medianOfNullable(sorted.map((r) => r.record.volume));
  const profile = salonHourlyProfile(sorted, now);
  const latestSeason = [...sorted].reverse()
    .find((r) => r.record.seasonCode !== null)?.record.seasonCode ?? null;
  // Nuit d'été : saison 0 (été documenté) ou conditions chaudes
  // justifiées, salon ≥ 24 °C et air entrant au moins 3 °C plus
  // frais : ventiler refroidit, bénéfice étiqueté dans la raison.
  const summerNight = (salonTemp: number | null, outdoorTemp: number | null): boolean =>
    latestSeason === 0
    || (salonTemp !== null && outdoorTemp !== null
      && salonTemp >= 24 && outdoorTemp >= 15 && outdoorTemp <= salonTemp - 3);
  const salonProfileReadings = profile.reduce((sum, h) => sum + h.count, 0);
  // Salon prévu à une heure : profil 7 j si au moins 2 relevés à
  // cette heure, sinon repli sur les valeurs récentes (dit dans l'UI).
  const predictedSalon = (t: number) => {
    const slot = profile[new Date(t).getHours()]!;
    const usable = slot.count >= 2;
    return {
      tempC: usable && slot.tempC !== null ? slot.tempC : salonTempC,
      rhPct: usable && slot.rhPct !== null ? slot.rhPct : salonRhPct,
      ha: usable && slot.ha !== null ? slot.ha : salonHa,
    };
  };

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
        const salon = predictedSalon(h.t);
        hours.push({
          t: h.t, outdoorTempC: h.tempC, outdoorRhPct: h.rhPct,
          expectedDeltaHa: salon.ha !== null && outHa !== null ? salon.ha - outHa : null,
          salonTempC: salon.tempC, salonRhPct: salon.rhPct,
          summerNight: summerNight(salon.tempC, h.tempC),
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
      const salon = predictedSalon(t);
      hours.push({
        t,
        outdoorTempC: medianOfNullable(sameHour.map((r) => usableValue(r, 'incomingTemp'))),
        outdoorRhPct: medianOfNullable(sameHour.map((r) => usableValue(r, 'incomingHumidity'))),
        expectedDeltaHa: medianOfNullable(sameHour.map((r) => r.psychro.deltaHa)),
        salonTempC: salon.tempC, salonRhPct: salon.rhPct,
        summerNight: summerNight(salon.tempC,
          medianOfNullable(sameHour.map((r) => usableValue(r, 'incomingTemp')))),
      });
    }
  }

  // Fenêtres : segments d'heures contiguës de même mode conseillé.
  // Les moyennes de fenêtre sont exactes (somme / nombre d'heures où
  // la valeur est connue), jamais une moyenne récursive pondérant les
  // dernières heures ; le plafonnement à 4 h et la fusion des mode 1
  // recalculent sur les heures réellement affichées.
  interface Segment {
    mode: 1 | 2 | 3;
    hours: HourInput[];
    /** Raison de la première heure du segment (conditions réelles). */
    firstReason: string;
    category: string;
    /** Retour mode 1 après essai borné à 4 h : raison dédiée. */
    cappedReturn: boolean;
  }
  const segments: Segment[] = [];
  for (const hour of hours) {
    const advice = adviseHour(hour, thresholds);
    const last = segments[segments.length - 1];
    const lastHour = last?.hours[last.hours.length - 1];
    // Même mode mais raison différente (matin froid puis air saturé) :
    // segments séparés, raison de chaque fenêtre juste.
    if (last && last.mode === advice.mode && last.category === advice.category
      && lastHour && lastHour.t + 3_600_000 === hour.t) {
      last.hours.push(hour);
    } else {
      segments.push({ mode: advice.mode, hours: [hour], firstReason: advice.reason, category: advice.category, cappedReturn: false });
    }
  }
  // Fenêtres d'essai réelles : une montée est bornée à 4 h dans
  // l'affichage même (ex. mode 2 de 18 h à 22 h, puis mode 1), pas une
  // fenêtre de conditions de 17 h avec un calcul à faire par Alexis.
  const capped: Segment[] = [];
  for (const segment of segments) {
    if (segment.mode !== 1 && segment.hours.length > 4) {
      capped.push({ ...segment, hours: segment.hours.slice(0, 4), cappedReturn: false });
      capped.push({ mode: 1, hours: segment.hours.slice(4), firstReason: segment.firstReason, category: 'retour', cappedReturn: true });
    } else {
      capped.push(segment);
    }
  }
  const mergedSegments: Segment[] = [];
  for (const segment of capped) {
    const last = mergedSegments[mergedSegments.length - 1];
    const lastHour = last?.hours[last.hours.length - 1];
    if (last && last.mode === 1 && segment.mode === 1 && lastHour
      && (last.cappedReturn || last.category === segment.category)
      && segment.hours[0] && lastHour.t + 3_600_000 === segment.hours[0].t) {
      last.hours.push(...segment.hours);
    } else {
      mergedSegments.push({ ...segment, hours: [...segment.hours] });
    }
  }
  const meanOf = (values: (number | null)[]): number | null => {
    const present = values.filter((v): v is number => v !== null);
    return present.length
      ? present.reduce((sum, v) => sum + v, 0) / present.length : null;
  };
  const merged: ProgrammeWindow[] = mergedSegments.map((segment) => {
    const first = segment.hours[0]!;
    const lastHour = segment.hours[segment.hours.length - 1]!;
    const expectedDeltaHa = meanOf(segment.hours.map((h) => h.expectedDeltaHa));
    const outdoorTempC = meanOf(segment.hours.map((h) => h.outdoorTempC));
    const outdoorRhPct = meanOf(segment.hours.map((h) => h.outdoorRhPct));
    const airflow = nominalAirflow(segment.mode);
    return {
      start: first.t,
      end: lastHour.t + 3_600_000,
      mode: segment.mode,
      // Raison régénérée sur les moyennes exactes de la fenêtre
      // affichée, pour rester juste ; retour d'essai : raison dédiée.
      // Raison de la première heure : régénérer sur les moyennes
      // d'une fenêtre hétérogène donnait une raison fausse (ex.
      // matin froid noyé dans une journée chaude).
      reason: segment.cappedReturn
        ? 'retour au mode habituel après l’essai borné à 4 h, puis comparer avant/après sur les relevés.'
        : segment.mode > 1 && segment.hours.some(
            (h) => h.summerNight && isNightHour(h.t))
          && !segment.firstReason.includes('nuit d’été')
          ? `nuit d’été, refroidissement nocturne : ${segment.firstReason}`
          : segment.firstReason,
      salonTempC: meanOf(segment.hours.map((h) => h.salonTempC)),
      startConditions: segment.mode === 1 ? null
        : `Démarrer seulement si le verdict de démarrage, calculé par `
          + `l’application sur mesures fraîches, dit « conditions remplies » : `
          + `salon ≥ ${fmtFr(thresholds.minSalonTempC)} °C, écart ΔHA `
          + `> ${fmtFr(DELTA_HA_THRESHOLD, 1)} g/m³, extérieur `
          + `≥ ${fmtFr(thresholds.minOutdoorTempC)} °C, air entrant pas `
          + `saturé à écart faible. Sinon attendre, par exemple la chauffe.`,
      expectedDeltaHa,
      outdoorTempC,
      outdoorRhPct,
      nominalAirflow: airflow,
      renewalPerHour: airflow !== null && volume ? airflow / volume : null,
    };
  });
  return { windows: merged, source, blockers, salonTempC, salonRhPct, salonProfileReadings };
}

// --- Verdict de démarrage (mesures fraîches, connecté) ---------------------

export interface StartVerdictInput {
  connected: boolean;
  /** Horodatage des mesures (ms), undefined si aucune. */
  at: number | undefined;
  salonTempC: number | null;
  salonRhPct: number | null;
  incomingTempC: number | null;
  incomingRhPct: number | null;
}

export interface StartVerdict {
  status: 'pret' | 'pas-encore' | 'indisponible';
  /** Mode conseillé maintenant (1 = ne pas monter). */
  mode: 1 | 2 | 3;
  /** Phrase principale, calculée par l'application. */
  headline: string;
  /** Raisons chiffrées, une par condition vérifiée. */
  reasons: string[];
  deltaHa: number | null;
}

/** Fraîcheur exigée : l'assistant émet ~toutes les 10 min. */
export const VERDICT_MAX_AGE_MS = 15 * 60_000;

/**
 * Verdict de démarrage : l'application vérifie les conditions
 * réelles croisées (température ET humidité), pas Alexis. Sans
 * connexion ou mesures fraîches complètes : « indisponible », dit
 * explicitement, jamais un verdict sur valeurs périmées.
 */
export function startVerdict(
  input: StartVerdictInput,
  thresholds: TrialThresholds = DEFAULT_THRESHOLDS,
  now = Date.now(),
): StartVerdict {
  const unavailable = (why: string): StartVerdict => ({
    status: 'indisponible', mode: 1, deltaHa: null, reasons: [why],
    headline: 'Verdict de démarrage indisponible : connecte-toi à la VMI '
      + 'pour que l’application vérifie les conditions réelles.',
  });
  if (!input.connected) return unavailable('Pas de connexion Bluetooth en cours.');
  if (input.at === undefined || now - input.at > VERDICT_MAX_AGE_MS) {
    return unavailable('Mesures trop anciennes pour trancher honnêtement.');
  }
  const { salonTempC, salonRhPct, incomingTempC, incomingRhPct } = input;
  if (salonTempC === null || salonRhPct === null
    || incomingTempC === null || incomingRhPct === null) {
    return unavailable('Mesures salon ou air entrant incomplètes.');
  }
  const salonHa = absoluteHumidity(salonTempC, salonRhPct);
  const incomingHa = absoluteHumidity(incomingTempC, incomingRhPct);
  const deltaHa = salonHa !== null && incomingHa !== null
    ? salonHa - incomingHa : null;
  const blockers: string[] = [];
  const summerNight = salonTempC >= 24 && incomingTempC >= 15
    && incomingTempC <= salonTempC - 3;
  if (isNightHour(now) && !summerNight) {
    blockers.push('nuit (22 h-6 h) : pas de montée proposée par défaut, sauf été chaud');
  }
  if (incomingTempC < thresholds.minOutdoorTempC) {
    blockers.push(`air entrant à ${fmtFr(incomingTempC, 1)} °C, sous le seuil `
      + `froid de ${fmtFr(thresholds.minOutdoorTempC)} °C : monter refroidirait`);
  }
  if (salonTempC < thresholds.minSalonTempC) {
    blockers.push(`salon à ${fmtFr(salonTempC, 1)} °C, sous le seuil de `
      + `${fmtFr(thresholds.minSalonTempC)} °C : attendre la chauffe`);
  }
  if (salonRhPct > thresholds.maxSalonRhPct) {
    blockers.push(`HR salon déjà haute (${fmtFr(salonRhPct)} %, seuil `
      + `${fmtFr(thresholds.maxSalonRhPct)} %)`);
  }
  if (deltaHa === null || deltaHa <= DELTA_HA_THRESHOLD) {
    blockers.push(`écart ΔHA ${deltaHa === null ? 'inconnu'
      : `${deltaHa >= 0 ? '+' : ''}${fmtFr(deltaHa, 2)} g/m³`} : monter `
      + `n'assécherait pas${incomingRhPct >= thresholds.maxIncomingRhPct
        ? `, air entrant saturé à ${fmtFr(incomingRhPct)} % HR` : ''}`);
  }
  const values = `salon ${fmtFr(salonTempC, 1)} °C / ${fmtFr(salonRhPct)} % HR, `
    + `air entrant ${fmtFr(incomingTempC, 1)} °C / ${fmtFr(incomingRhPct)} % HR, `
    + `ΔHA ${deltaHa === null ? 'inconnu'
      : `${deltaHa >= 0 ? '+' : ''}${fmtFr(deltaHa, 2)} g/m³`}`;
  if (blockers.length > 0) {
    return {
      status: 'pas-encore', mode: 1, deltaHa,
      headline: `Pas encore : rester en mode 1 (${values}).`,
      reasons: blockers,
    };
  }
  const mode = deltaHa !== null && deltaHa > thresholds.mode3DeltaHa ? 3 : 2;
  return {
    status: 'pret', mode, deltaHa,
    headline: `Conditions remplies : fenêtre mode ${mode} possible, `
      + `bornée à 4 h, retour mode 1 ensuite (${values}).`,
    reasons: [summerNight && isNightHour(now)
      ? 'nuit d’été : salon chaud et air entrant nettement plus frais, refroidissement nocturne bénéfique'
      : `salon assez chaud et écart franchement positif : monter `
        + `asséchera sans refroidir une maison froide`],
  };
}

/**
 * Bandeau garde-fou du programme, calculé sur les valeurs récentes
 * de l'historique : dès qu'un verdict frais existe (« pret » ou
 * « pas-encore », mesures live de moins de 15 min), il remplace le
 * bandeau, qui peut contredire la mesure réelle (cas 15/12/2026 :
 * salon récent 18,1 °C affiché bloquant alors que le verdict frais
 * lisait 21,0 °C et disait conditions remplies). Le bandeau ne
 * s'affiche que sans verdict frais, quand il est la seule
 * information disponible.
 */
export function visibleProgrammeBlockers(
  blockers: string[], verdict: StartVerdict,
): string[] {
  return verdict.status === 'indisponible' ? blockers : [];
}

// --- Comparaison par saison, puis par mode --------------------------------

/**
 * Comparer les modes sans la saison revient à comparer octobre à
 * décembre (retour Alexis 14/12/2026) : la VMI fournit le code Saison
 * dans chaque relevé, la comparaison se fait donc saison d'abord,
 * mode ensuite, conditions affichées. Quand un mode est absent d'une
 * saison ou que les conditions diffèrent trop, c'est dit explicitement
 * et aucune conclusion n'est tirée. Seuils de comparabilité :
 * heuristiques étiquetées (effectif ≥ 20 par mode, T entrant médiane
 * à 3 °C près, HR salon médiane à 10 points près).
 */
export interface SeasonModeComparison {
  season: number;
  modes: ModeSummary[];
  /** Modes 1/2/3 sans aucun relevé dans cette saison. */
  absentModes: number[];
  comparable: boolean;
  comparabilityNote: string;
}

export interface SeasonComparison {
  seasons: SeasonModeComparison[];
  /** Relevés sans code Saison : exclus de cette comparaison, comptés. */
  unknownSeasonCount: number;
}

export function summarizeBySeasonMode(rows: PreparedRow[]): SeasonComparison {
  const bySeason = new Map<number, PreparedRow[]>();
  let unknownSeasonCount = 0;
  for (const row of rows) {
    if (row.record.seasonCode === null) { unknownSeasonCount++; continue; }
    // Saison 0 (été documenté) est une saison comme les autres :
    // jamais exclue (voir le commentaire du plancher d'analyse).
    const group = bySeason.get(row.record.seasonCode) ?? [];
    group.push(row);
    bySeason.set(row.record.seasonCode, group);
  }
  const seasons = [...bySeason.entries()].sort(([a], [b]) => a - b)
    .map(([season, group]) => {
      const modes = summarizeByMode(group);
      const absentModes = [1, 2, 3].filter(
        (m) => !modes.some((summary) => summary.mode === m));
      const reasons: string[] = [];
      if (modes.length < 2) {
        reasons.push('un seul mode observé dans cette saison, rien à comparer');
      }
      for (const summary of modes) {
        if (summary.count < 20) {
          reasons.push(`mode ${summary.mode} : ${summary.count} relevé(s) seulement`);
        }
      }
      const spread = (values: (number | null)[]): number | null => {
        const present = values.filter((v): v is number => v !== null);
        return present.length >= 2 ? Math.max(...present) - Math.min(...present) : null;
      };
      const tempSpread = spread(modes.map((m) => m.medianIncomingTemp));
      if (tempSpread !== null && tempSpread > 3) {
        reasons.push(`températures entrantes médianes trop différentes (${fmtFr(tempSpread, 1)} °C d’écart)`);
      }
      const rhSpread = spread(modes.map((m) => m.medianSalonRh));
      if (rhSpread !== null && rhSpread > 10) {
        reasons.push(`HR salon médianes trop différentes (${fmtFr(rhSpread, 0)} points d’écart)`);
      }
      const comparable = reasons.length === 0;
      return {
        season,
        modes,
        absentModes,
        comparable,
        comparabilityNote: comparable
          ? 'Conditions assez proches pour une lecture descriptive côte à côte ; météo, occupation et chauffes non neutralisées, aucune causalité revendiquée.'
          : `Non comparable en l’état : ${reasons.join(' ; ')}. Les chiffres décrivent chaque mode dans ses conditions, ils ne disent pas quel mode assèche mieux.`,
      };
    });
  return { seasons, unknownSeasonCount };
}
