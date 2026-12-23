/**
 * Cœur pur du journal par créneau mode 2.
 *
 * État au 22/12/2026 : module local, NON branché à l'interface ni à
 * IndexedDB. Aucun journal n'est en service tant que les appels, le
 * mode dégradé visible, l'export depuis Données, la sauvegarde et le
 * test sur téléphone ne sont pas faits.
 *
 * Définitions figées avant première ligne : annonce de référence si
 * elle est calculée au moins 3 h avant le début du créneau ;
 * confirmation cherchée sur un relevé à ±30 min du début ; catégorie
 * franche/limite conservée telle quelle dans le journal, même si
 * l'écran affiche marge large/marge juste.
 */
import type { DailyProgramme, ProgrammeWindow, TrialThresholds } from './regulation';
import type { VmiRecord } from './records';

export const DECISION_JOURNAL_SCHEMA = 1;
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
  forecastFetchedAtMs: number | null;
  thresholds: TrialThresholds;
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
  /** Rempli a posteriori seulement, jamais à l'annonce. */
  confirmed: boolean | null;
  confirmationReadingAtMs: number | null;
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

export interface BuildDecisionJournalInput {
  computedAtMs: number;
  source: 'meteo' | 'historique';
  forecastFetchedAtMs: number | null;
  thresholds: TrialThresholds;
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
    }));
  const fingerprintInput = {
    computedAtMs: input.computedAtMs, source: input.source,
    forecastFetchedAtMs: finiteOrNull(input.forecastFetchedAtMs),
    thresholds: input.thresholds, appVersion: input.appVersion,
    appBuild: finiteOrNull(input.appBuild), historyAgeMs: finiteOrNull(input.historyAgeMs),
    salonProfileReadings: input.salonProfileReadings,
    seasonCode: finiteOrNull(input.seasonCode), stock: input.stock,
    blockers: input.blockers, windows,
  };
  const executionId = executionFingerprint(fingerprintInput);
  const execution: DecisionExecution = {
    schema: DECISION_JOURNAL_SCHEMA,
    executionId,
    computedAtMs: input.computedAtMs,
    computedAtIsoParis: isoParis(input.computedAtMs),
    source: input.source,
    forecastFetchedAtMs: finiteOrNull(input.forecastFetchedAtMs),
    thresholds: { ...input.thresholds },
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
    confirmed: null,
    confirmationReadingAtMs: null,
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
    // Une confirmation a posteriori remplace la ligne non confirmée,
    // jamais l'inverse.
    if (!existing || (existing.confirmed === null && line.confirmed !== null)) {
      lines.set(line.lineId, line);
    }
  }
  return {
    executions: [...executions.values()].sort((a, b) => a.computedAtMs - b.computedAtMs),
    lines: [...lines.values()].sort((a, b) => a.startMs - b.startMs || a.lineId.localeCompare(b.lineId)),
  };
}

export interface ConfirmationInput {
  confirmed: boolean;
  readingAtMs: number;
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
    confirmed: input.confirmed,
    confirmationReadingAtMs: input.readingAtMs,
    modeApplied: finiteOrNull(input.modeApplied),
    p0TempC: finiteOrNull(input.p0TempC),
    p1TempC: finiteOrNull(input.p1TempC),
    preheatRatePct: finiteOrNull(input.preheatRatePct),
  };
}

export interface ProgrammeJournalContext {
  computedAtMs: number;
  forecastFetchedAtMs: number | null;
  thresholds: TrialThresholds;
  appVersion: string | null;
  appBuild: number | null;
  seasonCode: number | null;
  stock: StockSnapshot;
}

/**
 * Adaptateur programme réel -> journal. Toujours pur et non branché :
 * l'appelant futur devra décider quand persister, afficher le mode
 * dégradé et prouver l'export sur téléphone.
 */
export function buildDecisionJournalFromProgramme(
  programme: DailyProgramme, context: ProgrammeJournalContext,
): DecisionJournal {
  return buildDecisionJournal({
    computedAtMs: context.computedAtMs,
    source: programme.source,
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
    modeApplied: nearest.mode,
    p0TempC: nearest.probeTemp,
    p1TempC: nearest.incomingTemp,
    preheatRatePct: nearest.preheatDutyPct,
  });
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
    && typeof value.headline === 'string';
}

export function isDecisionExecution(value: unknown): value is DecisionExecution {
  if (!isRecord(value)) return false;
  return value.schema === DECISION_JOURNAL_SCHEMA
    && typeof value.executionId === 'string'
    && Number.isFinite(value.computedAtMs)
    && (value.source === 'meteo' || value.source === 'historique')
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
      reference: 'annonce calculée au moins 3 h avant le début du créneau',
      confirmation: 'relevé à ±30 min du début du créneau',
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
    'debit_nominal_m3_h', 'confirme', 'mode_applique', 'p0_C', 'p1_C',
    'prechauffage_taux_pct', 'phrase',
  ];
  const rows = journal.lines.map((l) => [
    l.lineId, l.executionId, l.announcedAtIsoParis, l.startIsoParis, l.endIsoParis,
    l.mode, l.categorie, l.reference, l.expectedDeltaHa, l.outdoorTempC,
    l.outdoorRhPct, l.salonTempC, l.salonRhPct, l.nominalAirflowM3h,
    l.confirmed, l.modeApplied, l.p0TempC, l.p1TempC, l.preheatRatePct, l.headline,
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
