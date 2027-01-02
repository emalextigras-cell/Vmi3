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
 * haute, air entrant saturé à écart faible, ou nuit d'hiver
 * (22 h-6 h, Saison 1) ou nuit trop froide ; en été (Saison 0)
 * et intersaison (Saison 2) douce, fenêtre nocturne bornée
 * possible sous les mêmes garde-fous, étiquetée non validée.
 * Le verdict de démarrage, calculé par l'application sur
 * mesures fraîches quand Alexis est connecté, corrige la prévision
 * au moment de changer de mode : ce n'est pas à lui de vérifier.
 * Tous les seuils sont des heuristiques étiquetées et réglables.
 */
import { usableValue, type PreparedRow } from './quality';
import { FACTEUR_FENETRE_FRANCHE } from './seuils';
import type { VmiRecord } from './records';
import { absoluteHumidity } from './psychrometry';
import { medianOfNullable, weightedMedian, weightedQuantile } from './statistics';
import { summarizeByMode, type ModeSummary } from './analysis';
import {
  deriveMode2State, evaluateMode2,
  type Mode2Config, type Mode2Decision, type Mode2State,
} from './mode2-rule';
export { isNightHour } from './mode2-rule';
import {
  HISTORY_PROGRAMME_MAX_LATEST_AGE_MS, HISTORY_RECENT_BASIS_WINDOW_MS,
  latestHistoryAgeMs, recentSeasonCode,
} from './history-age';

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

export function saveAnalysisFloor(floor: AnalysisFloor): boolean {
  try { localStorage.setItem(FLOOR_KEY, JSON.stringify(floor)); return true; }
  catch { return false; }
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

/** Instant UTC d'une heure civile dans un fuseau IANA donné.
 * Open-Meteo est demandé en Europe/Paris : ses heures sans fuseau
 * doivent rester des heures de Saint-Saud même si le téléphone change
 * de fuseau. Méthode par décalage Intl, itérée deux fois pour les
 * transitions DST ; une heure répétée retient la première occurrence
 * rencontrée par l'itération, une heure inexistante est décalée par
 * le navigateur comme une heure civile invalide ordinaire. */
export function zonedCivilTimeToUtc(
  year: number, month: number, day: number,
  hour: number, minute: number, timeZone: string,
): number | null {
  if (![year, month, day, hour, minute].every(Number.isInteger)) return null;
  const wallUtc = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(wallUtc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute) return null;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const offsetAt = (utc: number): number => {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(utc))
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, Number(part.value)]));
    const asUtc = Date.UTC(
      parts.year!, parts.month! - 1, parts.day!,
      parts.hour! % 24, parts.minute!, parts.second!);
    return asUtc - Math.floor(utc / 1000) * 1000;
  };
  try {
    let utc = wallUtc - offsetAt(wallUtc);
    utc = wallUtc - offsetAt(utc);
    return Number.isFinite(utc) ? utc : null;
  } catch {
    return null;
  }
}

/** Âge lisible d'une prévision récupérée à l'ouverture. */
export function forecastAgeLabel(fetchedAt: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - fetchedAt) / 60_000));
  if (minutes < 1) return 'à l’instant';
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `il y a ${hours} h ${String(rest).padStart(2, '0')}` : `il y a ${hours} h`;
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
    // Heure civile Europe/Paris sans fuseau dans la réponse : lue
    // dans ce fuseau, pas dans celui du téléphone s'il voyage.
    const match = time.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (!match) continue;
    const t = zonedCivilTimeToUtc(
      Number(match[1]), Number(match[2]), Number(match[3]),
      Number(match[4]), Number(match[5]), 'Europe/Paris');
    if (t === null) continue;
    hours.push({ t, tempC: temp, rhPct: rh });
  }
  return hours.length ? { hours, fetchedAt } : null;
}

/** Délai maximal de récupération météo : au-delà, repli historique. */
export const FORECAST_TIMEOUT_MS = 10_000;

/** Rechargement météo au retour au premier plan : seulement si la
 * prévision récupérée a plus de 3 h (borne exacte non incluse), ou
 * si aucun essai n'a encore eu lieu. Un échec récent ne relance pas
 * en boucle : nouvel essai au plus tôt 15 min après le dernier. */
export const FORECAST_REFRESH_AFTER_MS = 3 * 3_600_000;
export const FORECAST_RETRY_AFTER_MS = 15 * 60_000;
export function shouldRefreshForecast(
  fetchedAt: number | null, lastAttemptAt: number | null, now: number,
): boolean {
  if (fetchedAt !== null) return now - fetchedAt > FORECAST_REFRESH_AFTER_MS;
  return lastAttemptAt === null || now - lastAttemptAt >= FORECAST_RETRY_AFTER_MS;
}

/** Récupère les prévisions ; null sans réseau, réponse invalide ou
 * délai dépassé (le programme retombe alors sur l'historique seul,
 * dit explicitement, au lieu de rester « en cours » indéfiniment). */
export async function fetchForecast(
  fetchFn: typeof fetch = fetch,
  timeoutMs = FORECAST_TIMEOUT_MS,
): Promise<Forecast | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(openMeteoUrl(), {
      cache: 'no-store', signal: controller.signal,
    });
    if (!response.ok) return null;
    return parseOpenMeteo(await response.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// --- Programme journalier modes 1/2/3 --------------------------------------

export interface TrialThresholds {
  /** Sortie si l'extérieur d'hiver passe sous ce seuil (°C) ;
   * entrée à seuil + 1 (hystérésis). Nom conservé pour les réglages stockés. */
  minOutdoorTempC: number;
  /** Sortie si le salon passe sous ce seuil (°C) ; entrée à seuil + 0,5. */
  minSalonTempC: number;
  /** Alerte HR salon haute au-delà de ce seuil (%), pas un blocage. */
  maxSalonRhPct: number;
  /** Avertissement air entrant saturé dès cette HR (%), pas un blocage. */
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

/** Bornes plausibles de saisie : hors bornes, jamais enregistré. */
export const THRESHOLD_BOUNDS: Record<keyof TrialThresholds, { min: number; max: number; label: string }> = {
  minOutdoorTempC: { min: -20, max: 20, label: 'air entrant P1 / extérieur prévu, sortie' },
  minSalonTempC: { min: 10, max: 30, label: 'salon, sortie' },
  maxSalonRhPct: { min: 40, max: 90, label: 'alerte HR salon' },
  maxIncomingRhPct: { min: 50, max: 100, label: 'avertissement air entrant saturé' },
  mode3DeltaHa: { min: 0.5, max: 10, label: 'mode 3 ΔHA' },
};

export type ThresholdDraft = Record<keyof TrialThresholds, string>;

export function thresholdsToDraft(t: TrialThresholds): ThresholdDraft {
  return Object.fromEntries(
    Object.entries(t).map(([k, v]) => [k, String(v).replace('.', ',')]),
  ) as ThresholdDraft;
}

/** Valide un brouillon de seuils sans rien enregistrer. */
export function validateThresholdDraft(
  draft: ThresholdDraft,
): { thresholds: TrialThresholds | null; errors: string[] } {
  const errors: string[] = [];
  const out = { ...DEFAULT_THRESHOLDS };
  for (const key of Object.keys(DEFAULT_THRESHOLDS) as (keyof TrialThresholds)[]) {
    const raw = draft[key]?.trim() ?? '';
    const value = raw === '' ? NaN : Number(raw.replace(',', '.'));
    const bound = THRESHOLD_BOUNDS[key];
    if (!Number.isFinite(value) || value < bound.min || value > bound.max) {
      errors.push(`${bound.label} : valeur entre ${bound.min} et ${bound.max} requise`);
    } else out[key] = value;
  }
  return { thresholds: errors.length ? null : out, errors };
}

export function thresholdsDifferFromFrozenBase(t: TrialThresholds): boolean {
  return (Object.keys(DEFAULT_THRESHOLDS) as (keyof TrialThresholds)[])
    .some((key) => t[key] !== DEFAULT_THRESHOLDS[key]);
}

const THRESHOLDS_KEY = 'vmi3-trial-thresholds';

export function parseThresholds(raw: string | null): TrialThresholds {
  if (!raw) return { ...DEFAULT_THRESHOLDS };
  try {
    const v = JSON.parse(raw) as Partial<TrialThresholds>;
    const out = { ...DEFAULT_THRESHOLDS };
    for (const key of Object.keys(out) as (keyof TrialThresholds)[]) {
      if (typeof v[key] === 'number' && Number.isFinite(v[key])
        && v[key]! >= THRESHOLD_BOUNDS[key].min
        && v[key]! <= THRESHOLD_BOUNDS[key].max) out[key] = v[key]!;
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

export function saveThresholds(thresholds: TrialThresholds): boolean {
  try { localStorage.setItem(THRESHOLDS_KEY, JSON.stringify(thresholds)); return true; }
  catch { return false; }
}

/**
 * Enregistre puis remonte à App, source canonique de la session.
 * Retourne false si l'écriture locale échoue : l'appelant doit le dire,
 * car un redémarrage retrouverait les anciens seuils.
 */
export function commitThresholds(
  next: TrialThresholds,
  onChange?: ((thresholds: TrialThresholds) => void) | undefined,
  save: (thresholds: TrialThresholds) => boolean = saveThresholds,
): boolean {
  const saved = save(next);
  onChange?.(next);
  return saved;
}

/** Débit nominal rapporté par la VMI selon mode + palier de vitesse,
 * table établie sur les relevés d'Alexis (97,8 % exacts, exceptions =
 * transitions). Débit théorique constructeur, pas mesuré dans les
 * gaines. Mode 3 : observé en mai 2026 à 200 m³, jamais à 337 m³ ni en hiver ; débit actuel inconnu, jamais extrapolé. */
export const NOMINAL_AIRFLOW: Record<number, Record<number, number>> = {
  1: { 1: 50, 2: 74, 3: 121, 4: 151, 5: 193 },
  2: { 1: 84, 2: 124, 3: 151, 4: 193, 5: 219 },
};

/** Débit nominal attendu au palier habituel (vitesse 3) d'un mode ;
 * null si non observé dans la configuration actuelle (mode 3 à 337 m³). */
export function nominalAirflow(mode: number, speed = 3): number | null {
  return NOMINAL_AIRFLOW[mode]?.[speed] ?? null;
}

export interface ProgrammeWindow {
  /** Début inclus, fin exclue (ms). */
  start: number;
  end: number;
  mode: 1 | 2 | 3;
  /** Pourquoi, détail complet (replié dans l'interface). */
  reason: string;
  /** Phrase principale en langage simple, seule affichée d'emblée. */
  headline: string;
  /** Raisons détaillées, une par condition, pour le détail replié. */
  details: string[];
  /** Cas limite : dans le bruit des capteurs / de la prévision. */
  limit: boolean;
  expectedDeltaHa: number | null;
  outdoorTempC: number | null;
  outdoorRhPct: number | null;
  /** Débit nominal prévu au palier habituel ; null = inconnu (mode 3). */
  nominalAirflow: number | null;
  /** Renouvellement théorique (vol/h) si le volume est connu. */
  renewalPerHour: number | null;
  /** Température salon prévue (profil 7 j), moyenne de la fenêtre. */
  salonTempC: number | null;
  /** HR salon prévue (profil 7 j), moyenne de la fenêtre. */
  salonRhPct: number | null;
  /** Champs non reconstructibles gelés pour le journal (1er janv. 2027). */
  category: string;
  outdoorHaGm3: number | null;
  salonHaGm3: number | null;
  salonDecisionTempC: number | null;
  salonProfileCountMin: number;
  salonProfileHoursUsed: number;
  hoursCount: number;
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
  /** Alertes non bloquantes (HR salon haute) sur valeurs récentes. */
  alerts: string[];
  salonTempC: number | null;
  salonRhPct: number | null;
  /** Relevés des 7 derniers jours ayant servi au profil horaire salon. */
  salonProfileReadings: number;
  /** Profil horaire complet, gelé tel quel dans le journal. */
  salonProfile: SalonHourProfile[];
  /** Pourquoi cette source : météo complète ou repli explicite. */
  sourceReason: string;
  /** Âge du dernier relevé historique, null si aucun. */
  latestHistoryAgeMs: number | null;
  /** Base salon récente disponible : médiane sur 6 h de relevés
   * terminée au dernier relevé, âgé de 26 h maximum. */
  recentBasisAvailable: boolean;
  /** Provenance affichée : âge réel du dernier relevé utilisé. */
  historyAgeLabel: string;
}

interface HourInput {
  t: number;
  outdoorTempC: number | null;
  outdoorRhPct: number | null;
  /** ΔHA attendu pour cette heure (g/m³), null si inconnu. */
  expectedDeltaHa: number | null;
  /** Salon prévu à cette heure (profil 7 j, repli récent) : affichage. */
  salonTempC: number | null;
  /** Température de décision d'entrée (quantile bas, voir profil). */
  salonDecisionTempC: number | null;
  salonRhPct: number | null;
  outdoorHaGm3: number | null;
  salonHaGm3: number | null;
  salonProfileCount: number;
  salonProfileUsed: boolean;
  /** Code Saison VMI le plus récent (0 été, 1 hiver, 2 intersaison). */
  seasonCode: number | null;
}

// --- Profil horaire salon (7 derniers jours) -------------------------------

export interface SalonHourProfile {
  hour: number;
  count: number;
  /** Médiane pondérée lissée : affichage « salon prévu ». */
  tempC: number | null;
  /**
   * Température de décision d'entrée du planning : min(quantile
   * bas 31,5 % brut pondéré, médiane lissée). La médiane est
   * optimiste une fois sur deux et le lissage décale le
   * franchissement du seuil de démarrage ; décider sur la valeur
   * basse évite d'annoncer une fenêtre sur un salon trop froid,
   * que le mode 2 refroidirait encore. Le verdict sur mesures
   * fraîches, lui, ne change pas.
   */
  decisionTempC: number | null;
  rhPct: number | null;
  ha: number | null;
}

/**
 * Profil salon par heure civile sur les 7 derniers jours (relevés
 * exploitables seulement, placeholders exclus) : médiane pondérée
 * par la récence, poids modeste (hier ×2, le reste ×1 : avec
 * 7 valeurs, une journée sans feu ne doit pas faire bouger le
 * profil comme le ferait une moyenne), puis lissage léger entre
 * heures voisines (25/50/25) pour l'affichage seulement, éviter
 * les sauts brutaux 18,9 -> 21,8. La décision d'entrée utilise
 * decisionTempC (quantile bas, non lissé), car le lissage décale
 * le franchissement du seuil de démarrage d'environ une heure.
 * Repère indirectement les chauffes du poêle. Descriptif, pas un
 * modèle thermique : un jour d'absence ou de chauffe décalée
 * trompera la prévision, d'où le verdict sur mesures fraîches.
 * Rejoué le 15/12/2026 sur l'export 15/11-15/12 (605 prévisions
 * horaires, profil construit sur les seuls jours précédents) :
 * erreur moyenne température médiane simple 1,37 °C, décroissance
 * (poids /2 tous les 3 j) + lissage 1,27, modeste hier ×2 +
 * lissage 1,28 ; HR 3,43 / 2,75 / 2,84 points ; humidité
 * absolue 0,77 / 0,61 / 0,64 g/m³. La décroissance est à peine
 * meilleure, la pondération modeste est gardée, plus prudente.
 * Décision au quantile bas 31,5 % depuis le 18/12/2026 :
 * compromis entre le 25 % initial, trop strict pendant les
 * chauffes du matin et du soir chez Alexis, et la médiane,
 * trop optimiste. Rejeu simplifié sur exports : plateau
 * 30–33 %, au-delà les cas nuisibles augmentent sans gain.
 */
export function salonHourlyProfile(
  rows: PreparedRow[], now = Date.now(),
): SalonHourProfile[] {
  const from = now - 7 * 24 * 3_600_000;
  const recent = rows.filter((r) => r.record.t >= from && r.record.t <= now);
  const raw = Array.from({ length: 24 }, (_, hour) => {
    const same = recent.filter((r) => new Date(r.record.t).getHours() === hour);
    const pairs = (pick: (r: PreparedRow) => number | null) =>
      same.flatMap((r) => {
        const value = pick(r);
        if (value === null) return [];
        const ageDays = (now - r.record.t) / 86_400_000;
        return [{ value, weight: ageDays < 2 ? 2 : 1 }];
      });
    return {
      hour,
      count: same.length,
      tempC: weightedMedian(pairs((r) => usableValue(r, 'salonTemp'))),
      tempQ25: weightedQuantile(
        pairs((r) => usableValue(r, 'salonTemp')), 0.315),
      rhPct: weightedMedian(pairs((r) => usableValue(r, 'salonHumidity'))),
      ha: weightedMedian(pairs((r) => r.psychro.haIn)),
    };
  });
  const smooth = (values: (number | null)[]): (number | null)[] =>
    values.map((v, h) => {
      const prev = values[(h + 23) % 24]!;
      const next = values[(h + 1) % 24]!;
      return v !== null && prev !== null && next !== null
        ? 0.25 * prev + 0.5 * v + 0.25 * next : v;
    });
  const temps = smooth(raw.map((h) => h.tempC));
  const rhs = smooth(raw.map((h) => h.rhPct));
  const has = smooth(raw.map((h) => h.ha));
  return raw.map((h, i) => ({
    hour: h.hour, count: h.count,
    tempC: temps[i]!,
    decisionTempC: h.tempQ25 !== null && temps[i] !== null
      ? Math.min(h.tempQ25, temps[i]!) : h.tempQ25 ?? temps[i]!,
    rhPct: rhs[i]!, ha: has[i]!,
  }));
}

const fmtFr = (v: number, digits = 0): string => v.toFixed(digits).replace('.', ',');

export function mode2Config(thresholds: TrialThresholds): Mode2Config {
  return {
    salonExitTempC: thresholds.minSalonTempC,
    outdoorExitTempC: thresholds.minOutdoorTempC,
    salonRhAlertPct: thresholds.maxSalonRhPct,
    incomingSaturationRhPct: thresholds.maxIncomingRhPct,
    mode3DeltaHa: thresholds.mode3DeltaHa,
  };
}

/**
 * Seuil de planning plus strict que le verdict frais : l'écart
 * n'est dit « prévu franc » que s'il dépasse 1,5 fois le seuil
 * d'entrée ; entre 1 et 1,5 fois, « limite, possible à confirmer
 * au démarrage ». Même franc, l'écart ne garantit pas la fenêtre
 * (le besoin HR prévu reste la cause principale d'échec) :
 * toujours « à confirmer au démarrage ». Calibré le 15/12/2026 en rejouant le
 * profil sur l'export 15/11-15/12 (68 cas où les autres conditions
 * d'entrée prévues étaient remplies) : au seuil simple, 75 % des
 * fenêtres prévues étaient confirmées par le réel ; à 1,25 fois,
 * 80 % ; à 1,5 fois, 92 % (au prix de fenêtres manquées, que le
 * verdict frais peut encore rattraper). Le planning anticipe, le
 * verdict sur mesures fraîches tranche.
 */
/** @deprecated Alias de compatibilité depuis le 18/12/2026, utiliser FACTEUR_FENETRE_FRANCHE. */
export const PLANNING_FIRM_FACTOR = FACTEUR_FENETRE_FRANCHE;

const HEADLINES: Record<string, string> = {
  nuit: 'Nuit : rester en mode 1.',
  'besoin-faible': 'Pas assez d’humidité à évacuer : rester en mode 1.',
  'salon-froid': 'Attendre la chauffe : rester en mode 1.',
  'froid-ext': 'Trop froid dehors : rester en mode 1.',
  'ecart-faible': 'Monter sécherait peu : rester en mode 1.',
  pause: 'Pause après la fenêtre : rester en mode 1.',
  sortie: 'Retour mode 1, puis pause.',
  inconnu: 'Conditions inconnues : rester en mode 1.',
  indetermine: 'Indéterminé : retour manuel en mode 1 si tu es en mode 2, puis pause.',
  'base-ancienne': 'Base salon trop ancienne : rester en mode 1, aucune montée proposée.',
};

/** Couverture météo utilisable : proche de 24 h contiguës dès l'heure courante. */
export function forecastCoverageHours(
  forecast: Forecast | null, now: number,
): ForecastHour[] {
  if (!forecast) return [];
  const startHour = new Date(now); startHour.setMinutes(0, 0, 0);
  const start = startHour.getTime();
  const upcoming = forecast.hours
    .filter((h) => h.t >= start && h.t < start + 24 * 3_600_000)
    .sort((a, b) => a.t - b.t);
  if (upcoming.length < 23) return [];
  if (upcoming[0]!.t > start + 3_600_000) return [];
  for (let i = 1; i < upcoming.length; i++) {
    if (upcoming[i]!.t - upcoming[i - 1]!.t > 3_600_000) return [];
  }
  return upcoming;
}

/**
 * Programme des prochaines 24 h à partir de l'heure courante, fenêtres
 * fusionnées par mode et raison. Avec prévisions : ΔHA attendu =
 * HA salon récente (médiane sur 6 h de relevés terminée au dernier
 * relevé, âgé de 26 h maximum) − HA extérieur prévu. Sans prévisions
 * (repli) : ΔHA et températures du profil historique par heure.
 */
export function dailyProgramme(
  rows: PreparedRow[], forecast: Forecast | null,
  thresholds: TrialThresholds = DEFAULT_THRESHOLDS, now = Date.now(),
): DailyProgramme {
  const sorted = [...rows].sort((a, b) => a.record.t - b.record.t);
  const historyAgeMs = latestHistoryAgeMs(sorted, now);
  const latestAt = historyAgeMs === null ? null : now - historyAgeMs;
  // Fenêtre de médiane inchangée : 6 h de relevés. Elle se termine au
  // dernier relevé disponible, pas à l'heure d'ouverture : après une
  // synchronisation le matin, l'ouverture le soir réutilise cette
  // base en affichant son âge, tant que le dernier relevé a ≤ 26 h.
  const recent = latestAt !== null
    && historyAgeMs !== null
    && historyAgeMs <= HISTORY_PROGRAMME_MAX_LATEST_AGE_MS
    ? sorted.filter((r) => r.record.t <= latestAt
      && r.record.t >= latestAt - HISTORY_RECENT_BASIS_WINDOW_MS)
    : [];
  const basis = recent.length >= 2 ? recent : [];
  const historyAgeLabel = historyAgeMs === null
    ? 'calculé sans relevé historique disponible'
    : `calculé sur des relevés d’il y a ${Math.round(historyAgeMs / 3_600_000)} h`
      + ` (médiane récente sur 6 h de relevés, âge maximal du dernier relevé ${HISTORY_PROGRAMME_MAX_LATEST_AGE_MS / 3_600_000} h)`;
  const salonTempC = medianOfNullable(basis.map((r) => usableValue(r, 'salonTemp')));
  const salonRhPct = medianOfNullable(basis.map((r) => usableValue(r, 'salonHumidity')));
  const salonHa = medianOfNullable(basis.map((r) => r.psychro.haIn));
  const volume = medianOfNullable(sorted.map((r) => r.record.volume));
  const profile = salonHourlyProfile(sorted, now);
  const latestSeason = recentSeasonCode(sorted, now);
  const salonProfileReadings = profile.reduce((sum, h) => sum + h.count, 0);
  // Salon prévu à une heure : profil 7 j si au moins 2 relevés à
  // cette heure, sinon repli sur les valeurs récentes (dit dans l'UI).
  // Base âgée de 6 à 26 h : elle prouve que l'historique est assez
  // récent pour annoncer et son âge est affiché, mais ses valeurs du
  // matin ou de la veille au soir ne remplacent pas le profil par
  // heure pour une heure sans profil. Le repli sur la base ne vaut
  // que si le dernier relevé a moins de 6 h.
  const basisFresh = historyAgeMs !== null
    && historyAgeMs <= HISTORY_RECENT_BASIS_WINDOW_MS;
  const predictedSalon = (t: number) => {
    const slot = profile[new Date(t).getHours()]!;
    const usable = slot.count >= 2;
    return {
      tempC: usable && slot.tempC !== null ? slot.tempC
        : basisFresh ? salonTempC : null,
      decisionTempC: usable && slot.decisionTempC !== null
        ? slot.decisionTempC : basisFresh ? salonTempC : null,
      rhPct: usable && slot.rhPct !== null ? slot.rhPct
        : basisFresh ? salonRhPct : null,
      ha: usable && slot.ha !== null ? slot.ha
        : basisFresh ? salonHa : null,
      profileCount: slot.count,
      profileUsed: usable,
    };
  };

  const blockers: string[] = [];
  const alerts: string[] = [];
  if (basisFresh && salonTempC !== null && salonTempC < thresholds.minSalonTempC + 0.5) {
    blockers.push(`salon à ${fmtFr(salonTempC, 1)} °C (démarrage à partir de ${fmtFr(thresholds.minSalonTempC + 0.5, 1)} °C)`);
  }
  if (basisFresh && salonRhPct !== null && salonRhPct > thresholds.maxSalonRhPct) {
    alerts.push(`alerte humidité haute : HR salon à ${fmtFr(salonRhPct)} % (au-dessus de ${fmtFr(thresholds.maxSalonRhPct)} %) : vérifier chauffe et sources d’humidité, pas un blocage en soi`);
  }

  if (basis.length === 0) {
    blockers.push(historyAgeMs === null
      ? 'base salon récente absente : aucun relevé historique'
      : `base salon récente absente ou trop ancienne : dernier relevé il y a ${Math.round(historyAgeMs / 3_600_000)} h, âge maximal ${HISTORY_PROGRAMME_MAX_LATEST_AGE_MS / 3_600_000} h`);
  }
  const startHour = new Date(now);
  startHour.setMinutes(0, 0, 0);
  const hours: HourInput[] = [];
  let source: DailyProgramme['source'] = 'historique';
  let sourceReason = forecast
    ? 'prévisions météo incomplètes ou trop anciennes pour couvrir les prochaines 24 h : repli historique explicite'
    : 'sans prévisions météo : repli historique explicite';
  if (forecast) {
    const upcoming = forecastCoverageHours(forecast, now);
    if (upcoming.length >= 23) {
      sourceReason = `prévisions météo contiguës sur ${upcoming.length} h`;
      source = 'meteo';
      for (const h of upcoming) {
        const outHa = absoluteHumidity(h.tempC, h.rhPct);
        const salon = predictedSalon(h.t);
        hours.push({
          t: h.t, outdoorTempC: h.tempC, outdoorRhPct: h.rhPct,
          expectedDeltaHa: salon.ha !== null && outHa !== null
            ? salon.ha - outHa : null,
          salonTempC: salon.tempC, salonDecisionTempC: salon.decisionTempC,
          salonRhPct: salon.rhPct,
          outdoorHaGm3: outHa, salonHaGm3: salon.ha,
          salonProfileCount: salon.profileCount,
          salonProfileUsed: salon.profileUsed,
          seasonCode: latestSeason,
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
        salonTempC: salon.tempC, salonDecisionTempC: salon.decisionTempC,
        salonRhPct: salon.rhPct,
        outdoorHaGm3: medianOfNullable(sameHour.map((r) => r.psychro.haOut)),
        salonHaGm3: salon.ha,
        salonProfileCount: salon.profileCount,
        salonProfileUsed: salon.profileUsed,
        seasonCode: latestSeason,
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
    details: string[];
    category: string;
    limit: boolean;
    /** Salon prévu prudent loin sous le seuil (première heure). */
    salonFarCold: boolean;
  }
  const segments: Segment[] = [];
  // Règle mode 2 rejouée heure par heure avec son état explicite,
  // en partant de l'état réel déduit de l'historique : fenêtre
  // bornée 4 h, pause 1 h, nouvelle vérification, hystérésis.
  let ruleState = deriveMode2State(sorted, now);
  // Cohérence bloqueur/fenêtres : sans base salon récente, le
  // bloqueur global dit « aucune montée proposée » ; le profil 7 j
  // seul ne doit pas proposer de fenêtre mode supérieur en
  // contradiction, ni à l'écran ni au journal. Recalculé à chaque
  // ouverture : dès que la base redevient fraîche, programme normal.
  const baseBlocker = basis.length === 0
    ? blockers.find((b) => b.includes('base salon récente')) ?? null : null;
  for (const hour of hours) {
    // Entrée du planning décidée sur la température prudente
    // (quantile bas, non lissée) ; une fenêtre déjà ouverte sort
    // sur la médiane prévue, et le verdict frais reste inchangé.
    const decisionTempC = ruleState.phase === 'mode2'
      ? hour.salonTempC : hour.salonDecisionTempC ?? hour.salonTempC;
    const decision: Mode2Decision = baseBlocker !== null
      ? {
        phase: 'mode1', action: 'rester-mode1', mode: 1,
        category: 'base-ancienne',
        reasons: [`${baseBlocker} : aucune fenêtre mode supérieur `
          + 'proposée tant que la base salon récente est absente ou '
          + 'trop ancienne, même si le profil 7 jours semble favorable'],
        warnings: [], entryDeltaHa: null, exitDeltaHa: null,
        nextState: ruleState,
      }
      : evaluateMode2(ruleState, {
        t: hour.t, salonTempC: decisionTempC, salonRhPct: hour.salonRhPct,
        incomingTempC: hour.outdoorTempC, incomingRhPct: hour.outdoorRhPct,
        deltaHa: hour.expectedDeltaHa, seasonCode: hour.seasonCode,
      }, mode2Config(thresholds));
    ruleState = decision.nextState;
    const details = [...decision.reasons, ...decision.warnings];
    if (decisionTempC !== null && hour.salonTempC !== null
      && hour.salonTempC - decisionTempC > 0.05) {
      // En tête : le « salon à X °C » des raisons est cette valeur
      // prudente prévue (première heure du créneau), pas une mesure
      // ni la moyenne du créneau affichée ensuite (16/12).
      details.unshift(`première heure du créneau : décision prudente `
        + `sur un salon prévu à ${fmtFr(decisionTempC, 1)} °C `
        + `(quantile bas 31,5 % des 7 derniers jours, lissage pour `
        + `l’affichage seulement), salon prévu médiane `
        + `${fmtFr(hour.salonTempC, 1)} °C à cette heure`);
    }
    const reason = details.join(' ; ');
    // Cas limite : dans le bruit des capteurs ou de la prévision.
    // Mode 1 bloqué de justesse (HR 48-50 %, écart à moins de 20 %
    // sous le seuil, salon ou extérieur à moins d'un pas sous le
    // démarrage) ou fenêtre prévue sous 1,5 fois le seuil d'écart.
    const ratio = hour.expectedDeltaHa !== null && decision.entryDeltaHa
      ? hour.expectedDeltaHa / decision.entryDeltaHa : null;
    // La nuit bloquante (hiver Saison 1, saison inconnue, ou nuit
    // trop froide hors hiver) est un garde-fou catégorique, pas un
    // cas limite de bruit : elle doit rester la raison principale
    // et fusionner 22 h-6 h en un seul créneau, même si une heure
    // de nuit est par ailleurs proche d'un seuil (bug 15/12 : nuit
    // découpée 22 h-0 h « nuit », 0 h-2 h « limite », 2 h-6 h
    // « nuit »). En été/intersaison douce, la nuit n'est pas une
    // catégorie bloquante : les garde-fous habituels tranchent.
    // Un bloqueur loin de son seuil annule le « limite » : salon
    // prévu prudent sous le seuil de sortie, HR sous 48 %, écart
    // sous 80 % du seuil ou extérieur sous le seuil de sortie.
    // Sinon « limite, dans le bruit » masquait un vrai « attendre
    // la chauffe » (16/12 : salon prudent 18,2 °C, HR 49 %).
    const farBlocker = decision.mode === 1 && (
      (decisionTempC !== null
        && decisionTempC < thresholds.minSalonTempC)
      || (hour.salonRhPct !== null && hour.salonRhPct < 48)
      || (ratio !== null && ratio < 0.8)
      || (hour.outdoorTempC !== null
        && hour.outdoorTempC < thresholds.minOutdoorTempC));
    const limit = baseBlocker !== null || decision.category === 'nuit' || farBlocker ? false
      : decision.mode >= 2
      ? ratio !== null && ratio < PLANNING_FIRM_FACTOR
      : (hour.salonRhPct !== null && hour.salonRhPct >= 48
          && hour.salonRhPct < 50)
        || (ratio !== null && ratio >= 0.8 && ratio < 1)
        || (decisionTempC !== null
          && decisionTempC >= thresholds.minSalonTempC
          && decisionTempC < thresholds.minSalonTempC + 0.5)
        || (hour.outdoorTempC !== null
          && hour.outdoorTempC >= thresholds.minOutdoorTempC
          && hour.outdoorTempC < thresholds.minOutdoorTempC + 1);
    const salonFarCold = baseBlocker === null && decision.mode === 1
      && decisionTempC !== null
      && decisionTempC < thresholds.minSalonTempC;
    const last = segments[segments.length - 1];
    const lastHour = last?.hours[last.hours.length - 1];
    if (last && last.mode === decision.mode && last.category === decision.category
      && last.limit === limit && last.salonFarCold === salonFarCold
      && lastHour && lastHour.t + 3_600_000 === hour.t) {
      last.hours.push(hour);
    } else {
      segments.push({
        mode: decision.mode, hours: [hour], firstReason: reason, details,
        category: decision.category, limit, salonFarCold,
      });
    }
  }
  const mergedSegments = segments;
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
      headline: segment.mode >= 2
        ? segment.limit
          ? `Limite : fenêtre mode ${segment.mode} possible, à confirmer au démarrage.`
          : `Écart prévu franc : fenêtre mode ${segment.mode} possible, à confirmer au démarrage.`
        : segment.category === 'nuit'
          ? HEADLINES.nuit!
          : segment.salonFarCold
            ? HEADLINES['salon-froid']!
            : segment.limit
            ? 'Limite, dans le bruit : rester en mode 1.'
            : (HEADLINES[segment.category] ?? 'Rester en mode 1.'),
      details: segment.details,
      limit: segment.limit,
      reason: segment.firstReason,
      salonTempC: meanOf(segment.hours.map((h) => h.salonTempC)),
      salonRhPct: meanOf(segment.hours.map((h) => h.salonRhPct)),
      startConditions: segment.mode === 1 ? null
        : `Démarrer seulement si le verdict de démarrage, calculé par `
          + `l’application sur mesures fraîches, dit « conditions remplies » : `
          + `salon ≥ ${fmtFr(thresholds.minSalonTempC + 0.5, 1)} °C, HR salon `
          + `≥ 50 %, écart ΔHA au moins max(1,0 ; 0,09 × écart de température) `
          + `g/m³, extérieur ≥ ${fmtFr(thresholds.minOutdoorTempC + 1)} °C. `
          + `Air entrant saturé ou HR salon au-dessus de `
          + `${fmtFr(thresholds.maxSalonRhPct)} % : avertissement affiché, pas `
          + `blocage. Sinon attendre, par exemple la chauffe.`,
      expectedDeltaHa,
      outdoorTempC,
      outdoorRhPct,
      category: segment.category,
      outdoorHaGm3: meanOf(segment.hours.map((h) => h.outdoorHaGm3)),
      salonHaGm3: meanOf(segment.hours.map((h) => h.salonHaGm3)),
      salonDecisionTempC: meanOf(segment.hours.map((h) => h.salonDecisionTempC)),
      salonProfileCountMin: Math.min(...segment.hours.map((h) => h.salonProfileCount)),
      salonProfileHoursUsed: segment.hours.filter((h) => h.salonProfileUsed).length,
      hoursCount: segment.hours.length,
      nominalAirflow: airflow,
      renewalPerHour: airflow !== null && volume ? airflow / volume : null,
    };
  });
  return {
    windows: merged, source, sourceReason, blockers, alerts, salonTempC,
    salonRhPct, salonProfileReadings, salonProfile: profile,
    latestHistoryAgeMs: historyAgeMs,
    recentBasisAvailable: basis.length > 0, historyAgeLabel,
  };
}

// --- Verdict de démarrage (mesures fraîches, connecté) ---------------------

export interface StartVerdictInput {
  connected: boolean;
  /** Plus ancien horodatage accepté salon/entrant (ms), undefined si aucun. */
  at: number | undefined;
  /** Horodatage accepté de la mesure salon seule ; repli sur `at`. */
  salonAt?: number | undefined;
  /** Horodatage accepté de la mesure air entrant seule ; repli sur `at`. */
  incomingAt?: number | undefined;
  salonTempC: number | null;
  salonRhPct: number | null;
  incomingTempC: number | null;
  incomingRhPct: number | null;
  /** État explicite de la règle (déduit de l'historique réel). */
  state?: Mode2State;
  /**
   * Code Saison VMI le plus récent (0 été, 1 hiver, 2
   * intersaison) ; absent/null = inconnu, nuit bloquée par
   * prudence. Fourni par l'UI depuis l'historique.
   */
  seasonCode?: number | null;
}


export interface StartVerdict {
  status: 'pret' | 'pas-encore' | 'indisponible' | 'indetermine';
  /** Température salon réellement utilisée dans le calcul. */
  salonTempUsedC: number | null;
  /** Mode conseillé maintenant (1 = ne pas monter). */
  mode: 1 | 2 | 3;
  /** Phrase principale, calculée par l'application. */
  headline: string;
  /** Raisons chiffrées, une par condition vérifiée. */
  reasons: string[];
  /** Avertissements non bloquants (saturation, HR haute). */
  warnings: string[];
  /** Décision complète de la règle, null si indisponible. */
  decision: Mode2Decision | null;
  deltaHa: number | null;
}

/** Fraîcheur exigée : l'assistant émet ~toutes les 10 min. */
export const VERDICT_MAX_AGE_MS = 15 * 60_000;
/** Âge négatif borné : petit décalage d'horloge toléré, au-delà
 * l'horodatage futur est une donnée invalide, jamais un verdict prêt. */
export const VERDICT_FUTURE_TOLERANCE_MS = 2 * 60_000;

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
    status: 'indisponible', mode: 1, deltaHa: null, salonTempUsedC: null,
    reasons: [why],
    warnings: [], decision: null,
    // Connecté mais mesures pas encore fraîches/complètes (juste
    // pendant un transfert historique manuel
    // de l'historique qui suspend le polling, ou flux salon/sondes
    // pas encore publiés) : ne jamais dire « connecte-toi » ni
    // « pas de connexion » alors que la bannière dit connecté
    // (bug 15/12, build 134).
    headline: 'Synchronise pour obtenir un verdict : connexion et '
      + 'mesures fraîches complètes du salon et de l’air entrant '
      + 'requises pour vérifier les conditions réelles.',
  });
  if (!input.connected) {
    // Symétrie : déconnecté mais sortie du mode 2 non vérifiable,
    // le conseil de retour manuel ne doit pas disparaître derrière
    // un simple « synchronise ».
    if (input.state?.phase === 'indetermine') {
      const ageMs = now - input.state.since;
      return {
        status: 'indetermine', mode: 1, deltaHa: null, salonTempUsedC: null,
        headline: 'Indéterminé : pas de connexion et sortie du mode 2 '
          + 'non vérifiable. Si tu es en mode 2, reviens manuellement '
          + 'en mode 1, puis pause de 1 h avant nouvelle vérification '
          + 'sur mesures fraîches.',
        reasons: [ageMs >= 3_600_000
          ? `dernier relevé mode 2 il y a ${Math.round(ageMs / 3_600_000)} h`
          : 'aucun relevé avec mode récent'],
        warnings: [], decision: null,
      };
    }
    return unavailable('Pas de connexion Bluetooth en cours.');
  }
  const { salonTempC, salonRhPct, incomingTempC, incomingRhPct } = input;
  // Péremption par mesure : chaque flux est jugé sur son propre âge,
  // borné des deux côtés. Donnée absente, périmée ou invalide =
  // indéterminé distinct : retour manuel en mode 1 conseillé si un
  // mode supérieur est en cours, âge affiché, pause de 1 h, jamais
  // un verdict prêt ni un « déjà revenu en mode 1 » inventé.
  const problems: string[] = [];
  const checkAge = (label: string, at: number | undefined): void => {
    if (at === undefined) { problems.push(`mesure ${label} absente`); return; }
    if (!Number.isFinite(at)) {
      problems.push(`mesure ${label} : horodatage invalide`); return;
    }
    const ageMs = now - at;
    if (ageMs > VERDICT_MAX_AGE_MS) {
      problems.push(`mesure ${label} périmée : vieille de `
        + `${Math.round(ageMs / 60_000)} min, valeur acceptée trop `
        + 'ancienne pour trancher honnêtement');
    } else if (ageMs < -VERDICT_FUTURE_TOLERANCE_MS) {
      problems.push(`mesure ${label} : horodatage dans le futur de `
        + `${Math.round(-ageMs / 60_000)} min, donnée invalide`);
    }
  };
  checkAge('salon', input.salonAt ?? input.at);
  checkAge('air entrant', input.incomingAt ?? input.at);
  const checkValue = (
    label: string, value: number | null, rh = false,
  ): void => {
    if (value === null || !Number.isFinite(value)
      || (rh && (value < 0 || value > 100))) {
      problems.push(`${label} absent ou invalide`
        + (value !== null ? ` (valeur reçue : ${value})` : ''));
    }
  };
  checkValue('température salon', salonTempC);
  checkValue('humidité salon', salonRhPct, true);
  checkValue('température air entrant', incomingTempC);
  checkValue('humidité air entrant', incomingRhPct, true);
  if (problems.length > 0) {
    return {
      status: 'indetermine', mode: 1, deltaHa: null, salonTempUsedC: null,
      headline: 'Indéterminé : données absentes, périmées ou invalides, '
        + 'on ne peut pas trancher. Si tu es en mode 2, reviens '
        + 'manuellement en mode 1, puis pause de 1 h avant nouvelle '
        + 'vérification sur mesures fraîches ; ne monte pas sur ces données.',
      reasons: problems, warnings: [], decision: null,
    };
  }
  // Température salon live utilisée telle quelle : la sonde
  // indépendante d'Alexis (20,1 °C) concordait avec l'application
  // et la télécommande (20 °C) le 18/12/2026, donc pas de
  // correction de résolution en dur.
  const salonTempUsedC = salonTempC!;
  const salonHa = absoluteHumidity(salonTempUsedC, salonRhPct!);
  const incomingHa = absoluteHumidity(incomingTempC!, incomingRhPct!);
  const deltaHa = salonHa !== null && incomingHa !== null
    ? salonHa - incomingHa : null;
  const decision = evaluateMode2(
    input.state ?? { phase: 'mode1', since: now },
    {
      t: now, salonTempC: salonTempUsedC, salonRhPct: salonRhPct!,
      incomingTempC: incomingTempC!, incomingRhPct: incomingRhPct!,
      deltaHa, seasonCode: input.seasonCode ?? null,
    },
    mode2Config(thresholds));
  const salonLabel = `salon ${fmtFr(salonTempC!, 1)} °C`;
  const values = `${salonLabel} / ${fmtFr(salonRhPct!)} % HR, `
    + `air entrant ${fmtFr(incomingTempC!, 1)} °C / ${fmtFr(incomingRhPct!)} % HR, `
    + `ΔHA ${deltaHa === null ? 'inconnu'
      : `${deltaHa >= 0 ? '+' : ''}${fmtFr(deltaHa, 2)} g/m³`}`;
  const headline = decision.category === 'indetermine'
    ? `Indéterminé : ${decision.reasons.join(' ; ')} (${values}).`
    : decision.action === 'entrer'
    ? `Conditions remplies : fenêtre mode ${decision.mode} possible, `
      + `bornée à 4 h, pause de 1 h ensuite (${values}).`
    : decision.action === 'rester-mode2'
      ? `Fenêtre mode ${decision.mode} en cours : conditions toujours `
        + `favorables, retour mode 1 dès qu’elles ne le seront plus (${values}).`
      : decision.action === 'sortir'
        ? `Retour mode 1 conseillé maintenant, puis pause de 1 h (${values}).`
        : decision.action === 'pause'
          ? `Pause après la fenêtre mode 2 : rester en mode 1, nouvelle `
            + `vérification ensuite sur mesures fraîches (${values}).`
          : `Pas encore : rester en mode 1 (${values}).`;
  return {
    status: decision.category === 'indetermine' ? 'indetermine'
      : decision.mode >= 2 ? 'pret' : 'pas-encore',
    mode: decision.mode, deltaHa, salonTempUsedC, headline,
    reasons: decision.reasons, warnings: decision.warnings, decision,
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
