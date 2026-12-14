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
  const volume = medianOfNullable(sorted.map((r) => r.record.volume));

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

  // Fenêtres : segments d'heures contiguës de même mode conseillé.
  // Les moyennes de fenêtre sont exactes (somme / nombre d'heures où
  // la valeur est connue), jamais une moyenne récursive pondérant les
  // dernières heures ; le plafonnement à 4 h et la fusion des mode 1
  // recalculent sur les heures réellement affichées.
  interface Segment {
    mode: 1 | 2 | 3;
    hours: HourInput[];
    /** Retour mode 1 après essai borné à 4 h : raison dédiée. */
    cappedReturn: boolean;
  }
  const segments: Segment[] = [];
  for (const hour of hours) {
    const advice = adviseHour(hour, salonTempC, salonRhPct, thresholds);
    const last = segments[segments.length - 1];
    const lastHour = last?.hours[last.hours.length - 1];
    if (last && last.mode === advice.mode && lastHour && lastHour.t + 3_600_000 === hour.t) {
      last.hours.push(hour);
    } else {
      segments.push({ mode: advice.mode, hours: [hour], cappedReturn: false });
    }
  }
  // Fenêtres d'essai réelles : une montée est bornée à 4 h dans
  // l'affichage même (ex. mode 2 de 18 h à 22 h, puis mode 1), pas une
  // fenêtre de conditions de 17 h avec un calcul à faire par Alexis.
  const capped: Segment[] = [];
  for (const segment of segments) {
    if (segment.mode !== 1 && segment.hours.length > 4) {
      capped.push({ mode: segment.mode, hours: segment.hours.slice(0, 4), cappedReturn: false });
      capped.push({ mode: 1, hours: segment.hours.slice(4), cappedReturn: true });
    } else {
      capped.push(segment);
    }
  }
  const mergedSegments: Segment[] = [];
  for (const segment of capped) {
    const last = mergedSegments[mergedSegments.length - 1];
    const lastHour = last?.hours[last.hours.length - 1];
    if (last && last.mode === 1 && segment.mode === 1 && lastHour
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
      reason: segment.cappedReturn
        ? 'retour au mode habituel après l’essai borné à 4 h, puis comparer avant/après sur les relevés.'
        : adviseHour(
          { t: first.t, outdoorTempC, outdoorRhPct, expectedDeltaHa },
          salonTempC, salonRhPct, thresholds).reason,
      expectedDeltaHa,
      outdoorTempC,
      outdoorRhPct,
      nominalAirflow: airflow,
      renewalPerHour: airflow !== null && volume ? airflow / volume : null,
    };
  });
  return { windows: merged, source, blockers, salonTempC, salonRhPct };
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
