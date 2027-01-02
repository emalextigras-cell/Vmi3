/**
 * Cœur pur du journal par créneau mode 2.
 *
 * État au 01/01/2027 : branché à l'interface (annonce du programme
 * dans Analyses, mode dégradé visible, export depuis Données,
 * inclusion en sauvegarde v7). Pas encore prouvé sur téléphone :
 * ne pas dire « en service » avant la première ligne relue après
 * redémarrage sur le Pixel.
 *
 * Définitions figées avant première ligne (schéma 2, 1er janv. 2027) :
 * annonce de référence si elle est calculée au moins 3 h avant le
 * début du créneau, 3 h pile incluse ; confirmation cherchée sur un
 * relevé à ±30 min du début, bornes incluses ; résultat explicite
 * en_attente, confirme, non_confirme ou absent, absent seulement
 * après la fenêtre ±30 min sans relevé ; catégorie franche/limite
 * conservée telle quelle, même si l'écran affiche marge large/juste.
 * Champs non reconstructibles gelés : source météo explicite et heure
 * de récupération, humidités absolues prévues dehors et salon, profil
 * salon horaire complet, température de décision, relevés par heure,
 * empreinte de la règle, bloqueurs par ligne en catégorie stable,
 * marqueur pause, identifiant de mesure de confirmation, dénominateurs.
 */
import type { DailyProgramme, ProgrammeWindow, SalonHourProfile, TrialThresholds } from './regulation';
import type { VmiRecord } from './records';
import { conditionsEntreeInstantaneesRemplies, MODE2_RULE_LOGIC_ID } from './mode2-rule';
import { absoluteHumidity } from './psychrometry';

export const DECISION_JOURNAL_SCHEMA = 2;
export const REFERENCE_MIN_LEAD_MS = 3 * 3_600_000;
export const CONFIRMATION_TOLERANCE_MS = 30 * 60_000;

export interface StockSnapshot {
  valueGm3: number | null;
  percentile: number | null;
  ageMs: number | null;
  /** Classe figée du critère stock lent, jamais recalculée ici. */
  classe: 'haut' | 'bas' | 'inconnu';
  quantile25Gm3?: number | null;
  relativeClasse?: 'haut' | 'bas' | 'inconnu';
  holesShare7d?: number | null;
  dataDays?: number;
  unavailableReason?: string | null;
}

export interface DecisionExecution {
  schema: typeof DECISION_JOURNAL_SCHEMA;
  executionId: string;
  computedAtMs: number;
  computedAtIsoParis: string;
  source: 'meteo' | 'historique';
  weatherSource: string;
  sourceReason: string;
  forecastFetchedAtMs: number | null;
  thresholds: TrialThresholds;
  ruleFingerprint: string;
  salonProfile: SalonHourProfile[];
  windowCount: number;
  referenceWindowCount: number;
  mode2WindowCount: number;
  appVersion: string | null;
  appBuild: number | null;
  historyAgeMs: number | null;
  salonProfileReadings: number;
  seasonCode: number | null;
  stock: StockSnapshot;
  blockers: string[];
}

export interface DecisionSlotLine {
  schema: typeof DECISION_JOURNAL_SCHEMA;
  lineId: string;
  executionId: string;
  announcedAtMs: number;
  announcedAtIsoParis: string;
  startMs: number;
  startIsoParis: string;
  endMs: number;
  endIsoParis: string;
  mode: 1 | 2 | 3;
  categorie: 'franche' | 'limite' | 'mode1';
  reference: boolean;
  headline: string;
  expectedDeltaHa: number | null;
  outdoorTempC: number | null;
  outdoorRhPct: number | null;
  salonTempC: number | null;
  salonRhPct: number | null;
  nominalAirflowM3h: number | null;
  category: string;
  blockerCategories: string[];
  pause: boolean;
  outdoorHaGm3: number | null;
  salonHaGm3: number | null;
  salonDecisionTempC: number | null;
  salonProfileCountMin: number;
  salonProfileHoursUsed: number;
  hoursCount: number;
  outcome: 'en_attente' | 'confirme' | 'non_confirme' | 'absent';
  /** Rempli a posteriori seulement, jamais à l'annonce. */
  confirmed: boolean | null;
  confirmationReadingAtMs: number | null;
  confirmationMeasurementId: string | null;
  modeApplied: number | null;
  p0TempC: number | null;
  p1TempC: number | null;
  preheatRatePct: number | null;
}

export interface DecisionJournal {
  executions: DecisionExecution[];
  lines: DecisionSlotLine[];
}

const finiteOrNull = (v: number | null | undefined): number | null =>
  v !== null && v !== undefined && Number.isFinite(v) ? v : null;

/** ISO avec décalage explicite Europe/Paris, sans décalage fixe codé. */
export function isoParis(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).formatToParts(new Date(ms));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const offset = get('timeZoneName').replace('GMT', '') || '+00:00';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}${offset}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Empreinte déterministe courte, pour dédupliquer une même exécution. */
export function executionFingerprint(value: unknown): string {
  const text = stableStringify(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `exec-${hash.toString(16).padStart(8, '0')}`;
}

/** Empreinte couvrant seuils, délais gelés et logique de règle. */
export function ruleFingerprintFor(thresholds: TrialThresholds, logicId: string): string {
  return executionFingerprint({
    schema: DECISION_JOURNAL_SCHEMA, thresholds, logicId,
    referenceMinLeadMs: REFERENCE_MIN_LEAD_MS,
    confirmationToleranceMs: CONFIRMATION_TOLERANCE_MS,
  }).replace('exec-', 'rule-');
}

/**
 * Définition d'analyse des références multiples (2 janv. 2027, avant
 * bilan) : les lignes écrites ne changent pas, mais pour compter un
 * créneau on retient la dernière annonce de référence (au moins 3 h
 * avant le début) pour ce créneau début-fin. Égalité d'heure : plus
 * grand lineId, déterministe.
 */
export function referenceLinesForAnalysis(journal: DecisionJournal): DecisionSlotLine[] {
  const bySlot = new Map<string, DecisionSlotLine>();
  for (const line of journal.lines) {
    if (!line.reference) continue;
    const key = `${line.startMs}:${line.endMs}`;
    const current = bySlot.get(key);
    if (!current || line.announcedAtMs > current.announcedAtMs
      || (line.announcedAtMs === current.announcedAtMs && line.lineId > current.lineId)) {
      bySlot.set(key, line);
    }
  }
  return [...bySlot.values()].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export interface BuildDecisionJournalInput {
  computedAtMs: number;
  source: 'meteo' | 'historique';
  weatherSource?: string;
  sourceReason?: string;
  forecastFetchedAtMs: number | null;
  thresholds: TrialThresholds;
  salonProfile?: SalonHourProfile[];
  appVersion: string | null;
  appBuild: number | null;
  historyAgeMs: number | null;
  salonProfileReadings: number;
  seasonCode: number | null;
  stock: StockSnapshot;
  blockers: string[];
  windows: ProgrammeWindow[];
}

/**
 * Construit une exécution et ses lignes de créneau. Fonction pure :
 * elle ne persiste rien et ne prétend pas qu'un journal est en service.
 */
export function buildDecisionJournal(input: BuildDecisionJournalInput): DecisionJournal {
  const windows = input.windows
    .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start)
    .map((w) => ({
      start: w.start, end: w.end, mode: w.mode, limit: w.limit,
      headline: w.headline, expectedDeltaHa: finiteOrNull(w.expectedDeltaHa),
      outdoorTempC: finiteOrNull(w.outdoorTempC), outdoorRhPct: finiteOrNull(w.outdoorRhPct),
      salonTempC: finiteOrNull(w.salonTempC), salonRhPct: finiteOrNull(w.salonRhPct),
      nominalAirflow: finiteOrNull(w.nominalAirflow),
      category: w.category || 'inconnu',
      outdoorHaGm3: finiteOrNull(w.outdoorHaGm3),
      salonHaGm3: finiteOrNull(w.salonHaGm3),
      salonDecisionTempC: finiteOrNull(w.salonDecisionTempC),
      salonProfileCountMin: Math.max(0, Math.floor(w.salonProfileCountMin) || 0),
      salonProfileHoursUsed: Math.max(0, Math.floor(w.salonProfileHoursUsed) || 0),
      hoursCount: Math.max(1, Math.floor(w.hoursCount) || 1),
    }));
  const salonProfile = (input.salonProfile ?? []).map((h) => ({
    hour: h.hour, count: Math.max(0, Math.floor(h.count) || 0),
    tempC: finiteOrNull(h.tempC), decisionTempC: finiteOrNull(h.decisionTempC),
    rhPct: finiteOrNull(h.rhPct), ha: finiteOrNull(h.ha),
  }));
  const weatherSource = input.weatherSource
    ?? (input.source === 'meteo' ? 'meteo' : 'historique');
  const sourceReason = input.sourceReason ?? '';
  const ruleFingerprint = ruleFingerprintFor(input.thresholds, MODE2_RULE_LOGIC_ID);
  // Identité par contenu annoncé, pas par heure de calcul : le
  // programme est recalculé chaque minute dans Analyses et après
  // chaque redémarrage. Même source, mêmes seuils, mêmes créneaux
  // (début, fin, mode, catégorie, limite, phrase) = même annonce,
  // la fusion garde la première heure. Les champs volatils ou de
  // détail (computedAt, âge historique, heure météo, profil exact,
  // valeurs prévues) restent gelés dans la première exécution sans
  // créer de doublon qui gonflerait les dénominateurs.
  const fingerprintInput = {
    source: input.source, weatherSource, ruleFingerprint,
    thresholds: input.thresholds,
    windows: windows.map((w) => ({
      start: w.start, end: w.end, mode: w.mode, limit: w.limit,
      category: w.category, headline: w.headline,
    })),
  };
  const executionId = executionFingerprint(fingerprintInput);
  const execution: DecisionExecution = {
    schema: DECISION_JOURNAL_SCHEMA,
    executionId,
    computedAtMs: input.computedAtMs,
    computedAtIsoParis: isoParis(input.computedAtMs),
    source: input.source,
    weatherSource, sourceReason,
    forecastFetchedAtMs: finiteOrNull(input.forecastFetchedAtMs),
    thresholds: { ...input.thresholds },
    ruleFingerprint, salonProfile,
    windowCount: windows.length,
    referenceWindowCount: windows.filter(
      (w) => w.start - input.computedAtMs >= REFERENCE_MIN_LEAD_MS).length,
    mode2WindowCount: windows.filter((w) => w.mode >= 2).length,
    appVersion: input.appVersion,
    appBuild: finiteOrNull(input.appBuild),
    historyAgeMs: finiteOrNull(input.historyAgeMs),
    salonProfileReadings: input.salonProfileReadings,
    seasonCode: finiteOrNull(input.seasonCode),
    stock: {
      valueGm3: finiteOrNull(input.stock.valueGm3),
      percentile: finiteOrNull(input.stock.percentile),
      ageMs: finiteOrNull(input.stock.ageMs),
      classe: input.stock.classe,
      quantile25Gm3: finiteOrNull(input.stock.quantile25Gm3),
      relativeClasse: input.stock.relativeClasse ?? 'inconnu',
      holesShare7d: finiteOrNull(input.stock.holesShare7d),
      dataDays: finiteOrNull(input.stock.dataDays) ?? 0,
      unavailableReason: input.stock.unavailableReason ?? null,
    },
    blockers: [...input.blockers],
  };
  const lines: DecisionSlotLine[] = windows.map((w) => ({
    schema: DECISION_JOURNAL_SCHEMA,
    lineId: `${executionId}:${w.start}:${w.mode}`,
    executionId,
    announcedAtMs: input.computedAtMs,
    announcedAtIsoParis: isoParis(input.computedAtMs),
    startMs: w.start,
    startIsoParis: isoParis(w.start),
    endMs: w.end,
    endIsoParis: isoParis(w.end),
    mode: w.mode,
    categorie: w.mode === 1 ? 'mode1' : w.limit ? 'limite' : 'franche',
    reference: w.start - input.computedAtMs >= REFERENCE_MIN_LEAD_MS,
    headline: w.headline,
    expectedDeltaHa: w.expectedDeltaHa,
    outdoorTempC: w.outdoorTempC,
    outdoorRhPct: w.outdoorRhPct,
    salonTempC: w.salonTempC,
    salonRhPct: w.salonRhPct,
    nominalAirflowM3h: w.nominalAirflow,
    category: w.category,
    blockerCategories: w.mode === 1 ? [w.category] : [],
    pause: w.category === 'pause' || w.category === 'sortie',
    outdoorHaGm3: w.outdoorHaGm3,
    salonHaGm3: w.salonHaGm3,
    salonDecisionTempC: w.salonDecisionTempC,
    salonProfileCountMin: w.salonProfileCountMin,
    salonProfileHoursUsed: w.salonProfileHoursUsed,
    hoursCount: w.hoursCount,
    outcome: 'en_attente' as const,
    confirmed: null,
    confirmationReadingAtMs: null,
    confirmationMeasurementId: null,
    modeApplied: null,
    p0TempC: null,
    p1TempC: null,
    preheatRatePct: null,
  }));
  return { executions: [execution], lines };
}

/** Fusion dédupliquée par identifiant, ordre chronologique stable. */
export function mergeDecisionJournal(
  current: DecisionJournal, incoming: DecisionJournal,
): DecisionJournal {
  const executions = new Map<string, DecisionExecution>();
  for (const e of [...current.executions, ...incoming.executions]) {
    if (!executions.has(e.executionId)) executions.set(e.executionId, e);
  }
  const lines = new Map<string, DecisionSlotLine>();
  for (const line of [...current.lines, ...incoming.lines]) {
    const existing = lines.get(line.lineId);
    // Confirmation > absent > en attente, jamais l'inverse.
    const rank = (l: DecisionSlotLine): number =>
      l.outcome === 'confirme' || l.outcome === 'non_confirme' ? 2
        : l.outcome === 'absent' ? 1 : 0;
    if (!existing || rank(line) > rank(existing)) lines.set(line.lineId, line);
  }
  return {
    executions: [...executions.values()].sort((a, b) => a.computedAtMs - b.computedAtMs),
    lines: [...lines.values()].sort((a, b) => a.startMs - b.startMs || a.lineId.localeCompare(b.lineId)),
  };
}

export interface ConfirmationInput {
  confirmed: boolean;
  readingAtMs: number;
  measurementId?: string | null;
  modeApplied: number | null;
  p0TempC: number | null;
  p1TempC: number | null;
  preheatRatePct: number | null;
}

/**
 * Applique une confirmation seulement si le relevé est à ±30 min du
 * début. Hors tolérance : ligne inchangée, pas de confirmation inventée.
 */
export function confirmDecisionLine(
  line: DecisionSlotLine, input: ConfirmationInput,
): DecisionSlotLine {
  if (!Number.isFinite(input.readingAtMs)
    || Math.abs(input.readingAtMs - line.startMs) > CONFIRMATION_TOLERANCE_MS) {
    return line;
  }
  return {
    ...line,
    outcome: input.confirmed ? 'confirme' as const : 'non_confirme' as const,
    confirmed: input.confirmed,
    confirmationReadingAtMs: input.readingAtMs,
    confirmationMeasurementId: input.measurementId ?? null,
    modeApplied: finiteOrNull(input.modeApplied),
    p0TempC: finiteOrNull(input.p0TempC),
    p1TempC: finiteOrNull(input.p1TempC),
    preheatRatePct: finiteOrNull(input.preheatRatePct),
  };
}

/**
 * Marque absent seulement après la fenêtre ±30 min passée sans relevé.
 * À la borne exacte, encore en attente : un relevé à +30 min reste valide.
 */
export function markAbsentDecisionLine(
  line: DecisionSlotLine, nowMs: number,
): DecisionSlotLine {
  if (line.outcome !== 'en_attente' || !Number.isFinite(nowMs)
    || nowMs <= line.startMs + CONFIRMATION_TOLERANCE_MS) return line;
  return { ...line, outcome: 'absent' as const };
}

export interface ProgrammeJournalContext {
  computedAtMs: number;
  weatherSource?: string;
  forecastFetchedAtMs: number | null;
  thresholds: TrialThresholds;
  appVersion: string | null;
  appBuild: number | null;
  seasonCode: number | null;
  stock: StockSnapshot;
}

/**
 * Adaptateur programme réel -> journal. Pur : l'appelant (App)
 * persiste, affiche le mode dégradé et déduplique par executionId.
 */
export function buildDecisionJournalFromProgramme(
  programme: DailyProgramme, context: ProgrammeJournalContext,
): DecisionJournal {
  return buildDecisionJournal({
    computedAtMs: context.computedAtMs,
    source: programme.source,
    weatherSource: context.weatherSource
      ?? (programme.source === 'meteo' ? 'open-meteo' : 'historique'),
    sourceReason: programme.sourceReason,
    salonProfile: programme.salonProfile,
    forecastFetchedAtMs: programme.source === 'meteo'
      ? context.forecastFetchedAtMs : null,
    thresholds: context.thresholds,
    appVersion: context.appVersion,
    appBuild: context.appBuild,
    historyAgeMs: programme.latestHistoryAgeMs,
    salonProfileReadings: programme.salonProfileReadings,
    seasonCode: context.seasonCode,
    stock: context.stock,
    blockers: programme.blockers,
    windows: programme.windows,
  });
}

/**
 * Confirmation depuis l'historique réel : relevé le plus proche du
 * début, seulement à ±30 min. Le booléen confirmé vient du verdict
 * d'entrée calculé par l'appelant, jamais déduit ici du seul mode.
 * Mode, P0, P1 et préchauffage sont copiés du relevé choisi.
 */
export function confirmDecisionLineFromRecords(
  line: DecisionSlotLine,
  records: readonly VmiRecord[],
  confirmed: boolean,
): DecisionSlotLine {
  let nearest: VmiRecord | null = null;
  for (const record of records) {
    if (!Number.isFinite(record.t)) continue;
    if (Math.abs(record.t - line.startMs) > CONFIRMATION_TOLERANCE_MS) continue;
    if (!nearest || Math.abs(record.t - line.startMs) < Math.abs(nearest.t - line.startMs)) {
      nearest = record;
    }
  }
  if (!nearest) return line;
  return confirmDecisionLine(line, {
    confirmed,
    readingAtMs: nearest.t,
    measurementId: `${nearest.t}:${nearest.mode ?? 'inconnu'}:${nearest.source}`,
    modeApplied: nearest.mode,
    p0TempC: nearest.probeTemp,
    p1TempC: nearest.incomingTemp,
    preheatRatePct: nearest.preheatDutyPct,
  });
}

/**
 * Résolution a posteriori de tout le journal, pure et idempotente.
 *
 * Une ligne n'est résolue que fenêtre ±30 min fermée (maintenant
 * strictement après début + 30 min) : avant, un relevé plus proche
 * peut encore arriver et changer le relevé choisi. Le relevé retenu
 * est le plus proche du début parmi les relevés complets (salon et
 * entrant, température et HR, ΔHA calculable) ; un relevé incomplet
 * ne vaut ni favorable ni défavorable et ne bloque pas un relevé
 * complet voisin dans la fenêtre. Sans relevé complet dans la
 * fenêtre : absent. Une ligne déjà absente est re-résolue si
 * l'historique téléchargé plus tard apporte le relevé : absent
 * monte en confirme/non_confirme, jamais l'inverse, et une ligne
 * confirmée ne bouge plus.
 *
 * « Confirme » recalcute les conditions d'entrée instantanées sur le
 * relevé retenu avec les seuils gelés dans l'exécution annoncée,
 * jamais les seuils courants : ligne mode ≥ 2 confirmée si les
 * conditions sont remplies, ligne mode 1 confirmée si elles ne le
 * sont pas. Limite dite : l'état pause éventuel au début du
 * créneau n'est pas connu du journal, la confirmation juge les
 * conditions instantanées hors pause. Exécution introuvable (seuils
 * gelés inconnus) : ligne laissée telle quelle, rien supposé.
 */
export function resolveDecisionJournal(
  journal: DecisionJournal,
  records: readonly VmiRecord[],
  nowMs: number,
): DecisionJournal {
  if (!Number.isFinite(nowMs)) return journal;
  const executions = new Map(journal.executions.map((e) => [e.executionId, e]));
  let changed = false;
  const lines = journal.lines.map((line) => {
    if (line.outcome === 'confirme' || line.outcome === 'non_confirme') return line;
    if (nowMs <= line.startMs + CONFIRMATION_TOLERANCE_MS) return line;
    const execution = executions.get(line.executionId);
    if (!execution) return line;
    let nearest: VmiRecord | null = null;
    let nearestDeltaHa: number | null = null;
    for (const record of records) {
      if (!Number.isFinite(record.t)
        || Math.abs(record.t - line.startMs) > CONFIRMATION_TOLERANCE_MS) continue;
      if (record.salonTemp === null || record.salonHumidity === null
        || record.incomingTemp === null || record.incomingHumidity === null) continue;
      const salonHa = absoluteHumidity(record.salonTemp, record.salonHumidity);
      const incomingHa = absoluteHumidity(record.incomingTemp, record.incomingHumidity);
      if (salonHa === null || incomingHa === null) continue;
      const distance = Math.abs(record.t - line.startMs);
      if (!nearest || distance < Math.abs(nearest.t - line.startMs)
        || (distance === Math.abs(nearest.t - line.startMs) && record.t < nearest.t)) {
        nearest = record;
        nearestDeltaHa = salonHa - incomingHa;
      }
    }
    if (!nearest) {
      const absent = markAbsentDecisionLine(
        { ...line, outcome: 'en_attente' as const }, nowMs);
      if (absent.outcome !== line.outcome) changed = true;
      return absent;
    }
    const thresholds = execution.thresholds;
    const entryMet = conditionsEntreeInstantaneesRemplies({
      t: nearest.t,
      salonTempC: nearest.salonTemp,
      salonRhPct: nearest.salonHumidity,
      incomingTempC: nearest.incomingTemp,
      incomingRhPct: nearest.incomingHumidity,
      deltaHa: nearestDeltaHa,
      seasonCode: nearest.seasonCode,
    }, {
      salonExitTempC: thresholds.minSalonTempC,
      outdoorExitTempC: thresholds.minOutdoorTempC,
      salonRhAlertPct: thresholds.maxSalonRhPct,
      incomingSaturationRhPct: thresholds.maxIncomingRhPct,
      mode3DeltaHa: thresholds.mode3DeltaHa,
    });
    const resolved = confirmDecisionLineFromRecords(
      { ...line, outcome: 'en_attente' as const }, [nearest],
      line.mode >= 2 ? entryMet : !entryMet);
    if (resolved.outcome !== line.outcome) changed = true;
    return resolved;
  });
  return changed ? { executions: journal.executions, lines } : journal;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function isDecisionSlotLine(value: unknown): value is DecisionSlotLine {
  if (!isRecord(value)) return false;
  return value.schema === DECISION_JOURNAL_SCHEMA
    && typeof value.lineId === 'string'
    && typeof value.executionId === 'string'
    && Number.isFinite(value.announcedAtMs)
    && Number.isFinite(value.startMs)
    && Number.isFinite(value.endMs)
    && (value.mode === 1 || value.mode === 2 || value.mode === 3)
    && (value.categorie === 'franche' || value.categorie === 'limite' || value.categorie === 'mode1')
    && typeof value.reference === 'boolean'
    && typeof value.headline === 'string'
    && typeof value.category === 'string'
    && Array.isArray(value.blockerCategories)
    && typeof value.pause === 'boolean'
    && (value.outcome === 'en_attente' || value.outcome === 'confirme'
      || value.outcome === 'non_confirme' || value.outcome === 'absent')
    && Number.isFinite(value.salonProfileCountMin)
    && Number.isFinite(value.salonProfileHoursUsed)
    && Number.isFinite(value.hoursCount);
}

export function isDecisionExecution(value: unknown): value is DecisionExecution {
  if (!isRecord(value)) return false;
  return value.schema === DECISION_JOURNAL_SCHEMA
    && typeof value.executionId === 'string'
    && Number.isFinite(value.computedAtMs)
    && (value.source === 'meteo' || value.source === 'historique')
    && typeof value.weatherSource === 'string'
    && typeof value.sourceReason === 'string'
    && typeof value.ruleFingerprint === 'string'
    && Array.isArray(value.salonProfile)
    && Number.isFinite(value.windowCount)
    && Number.isFinite(value.referenceWindowCount)
    && Number.isFinite(value.mode2WindowCount)
    && isRecord(value.thresholds)
    && isRecord(value.stock)
    && Array.isArray(value.blockers);
}

/** Relit un journal stocké sans inventer : entrées invalides écartées et comptées. */
export function parseDecisionJournal(value: unknown): {
  journal: DecisionJournal; discarded: number;
} {
  if (!isRecord(value)) return { journal: { executions: [], lines: [] }, discarded: 0 };
  const rawExecutions = Array.isArray(value.executions) ? value.executions : [];
  const rawLines = Array.isArray(value.lines) ? value.lines : [];
  const executions = rawExecutions.filter(isDecisionExecution);
  const lines = rawLines.filter(isDecisionSlotLine);
  return {
    journal: mergeDecisionJournal({ executions: [], lines: [] }, { executions, lines }),
    discarded: (rawExecutions.length - executions.length) + (rawLines.length - lines.length),
  };
}

export function decisionJournalJson(journal: DecisionJournal): string {
  return JSON.stringify({
    schema: DECISION_JOURNAL_SCHEMA,
    timeZone: 'Europe/Paris',
    definitions: {
      reference: 'annonce calculée au moins 3 h avant le début du créneau ; analyse : dernière annonce de référence par créneau début-fin, lignes toutes conservées',
      confirmation: 'relevé à ±30 min du début du créneau, bornes incluses',
      outcome: 'en_attente, confirme, non_confirme, absent seulement après la fenêtre ±30 min sans relevé',
      frozenFields: 'source météo, humidités absolues prévues, profil salon horaire, température de décision, relevés par heure, empreinte de la règle, bloqueurs par ligne, pause, dénominateurs',
      categorie: 'franche/limite du moteur, marge large/marge juste à l’écran seulement',
    },
    executions: journal.executions,
    lines: journal.lines,
  }, null, 2);
}

const csvCell = (v: string | number | boolean | null): string => {
  if (v === null) return '';
  const text = typeof v === 'number'
    ? String(v).replace('.', ',')
    : typeof v === 'boolean' ? (v ? 'oui' : 'non') : v;
  return /[;"\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export function decisionJournalCsv(journal: DecisionJournal): string {
  const header = [
    'line_id', 'execution_id', 'annonce_iso_paris', 'debut_iso_paris', 'fin_iso_paris',
    'mode', 'categorie', 'reference', 'delta_ha_prevu_g_m3', 'exterieur_prevu_C',
    'exterieur_prevu_hr_pct', 'salon_prevu_C', 'salon_prevu_hr_pct',
    'debit_nominal_m3_h', 'categorie_blocage', 'pause', 'ha_dehors_prevue_g_m3',
    'ha_salon_prevue_g_m3', 'salon_decision_C', 'profil_releves_min',
    'profil_heures_utilisees', 'heures_creneau', 'resultat', 'confirme',
    'mesure_confirmation_id', 'mode_applique', 'p0_C', 'p1_C',
    'prechauffage_taux_pct', 'phrase',
  ];
  const rows = journal.lines.map((l) => [
    l.lineId, l.executionId, l.announcedAtIsoParis, l.startIsoParis, l.endIsoParis,
    l.mode, l.categorie, l.reference, l.expectedDeltaHa, l.outdoorTempC,
    l.outdoorRhPct, l.salonTempC, l.salonRhPct, l.nominalAirflowM3h,
    l.category, l.pause, l.outdoorHaGm3, l.salonHaGm3, l.salonDecisionTempC,
    l.salonProfileCountMin, l.salonProfileHoursUsed, l.hoursCount, l.outcome,
    l.confirmed, l.confirmationMeasurementId, l.modeApplied, l.p0TempC,
    l.p1TempC, l.preheatRatePct, l.headline,
  ].map(csvCell).join(';'));
  return `\uFEFF${[header.join(';'), ...rows].join('\n')}\n`;
}

export interface DecisionJournalExportFile {
  name: string;
  mime: string;
  content: string;
}

/**
 * Fichiers d'export prêts pour Données, sans les brancher à l'écran.
 * Journal vide : fichiers quand même produits, définitions incluses,
 * aucune ligne inventée.
 */
export function decisionJournalExportFiles(
  journal: DecisionJournal, exportedAtMs: number,
): DecisionJournalExportFile[] {
  const stamp = isoParis(exportedAtMs).slice(0, 10) || 'sans-date';
  return [
    {
      name: `vmi-journal-decisions-${stamp}.json`,
      mime: 'application/json',
      content: decisionJournalJson(journal),
    },
    {
      name: `vmi-journal-decisions-${stamp}.csv`,
      mime: 'text/csv;charset=utf-8',
      content: decisionJournalCsv(journal),
    },
  ];
}
