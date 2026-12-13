/**
 * Rapports et exports — repris de Vmi2 après audit :
 * CSV analytique, sauvegarde JSON v4 (lecture Vmi2 v1-v3 pour migration),
 * diagnostic IA assaini, rapport texte. Aucune source originale incluse
 * sans opt-in explicite.
 */
import type { PreparedRow, QualityReport } from './quality';
import type { PeriodAnalysis } from './analysis';
import { isValidRecord, type VmiRecord } from './records';

const fr = (value: number | null, digits = 2): string =>
  value === null ? '' : value.toFixed(digits).replace('.', ',');

function isoLocal(t: number): string {
  const d = new Date(t);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** CSV analytique : séparateur ;, virgule décimale, BOM UTF-8, provenance. */
export function analyticCsv(rows: PreparedRow[]): string {
  const header = [
    'date_heure', 'salon_temp_C', 'salon_hum_rel_pct', 'salon_hum_abs_g_m3',
    'salon_point_rosee_C', 'entrant_temp_C', 'entrant_hum_rel_pct',
    'entrant_hum_abs_g_m3', 'delta_hum_abs_g_m3', 'sonde_p0_temp_C',
    'sonde_p0_hum_rel_pct', 'exterieur_temp_C', 'mode_brut', 'vitesse_code',
    'debit_m3_h', 'tachy_rpm', 'pwm', 'evenement', 'indice_encrassement_pct',
    'source', 'date_brute_vmi_plus', 'date_reconstruite',
  ].join(';');
  const lines = rows.map(({ record: r, psychro: p }) => [
    isoLocal(r.t), fr(r.salonTemp, 1), fr(r.salonHumidity, 1), fr(p.haIn),
    fr(p.dewIn, 1), fr(r.incomingTemp, 1), fr(r.incomingHumidity, 1),
    fr(p.haOut), fr(p.deltaHa), fr(r.probeTemp, 1), fr(r.probeHumidity, 1),
    fr(r.outdoorTemp, 1), fr(r.mode, 0), fr(r.speedCode, 0), fr(r.airflow, 0),
    fr(r.rpm, 0), fr(r.pwm, 0), fr(r.event, 0), fr(r.filterIndexPct, 0),
    r.source, r.rawDate, r.reconstructed ? 'oui' : 'non',
  ].join(';'));
  return `\uFEFF${[header, ...lines].join('\r\n')}\r\n`;
}

export interface BackupV4 {
  schema: 'vmi3-backup';
  version: 4;
  exportedAt: string;
  importedRecords: VmiRecord[];
  historyLines: string[];
  historyHeader: string | null;
}

export function makeBackup(
  importedRecords: VmiRecord[], historyLines: string[], historyHeader: string | null,
): BackupV4 {
  return {
    schema: 'vmi3-backup', version: 4, exportedAt: new Date().toISOString(),
    importedRecords, historyLines, historyHeader,
  };
}

export interface RestoredBackup {
  importedRecords: VmiRecord[];
  historyLines: string[];
  historyHeader: string | null;
  origin: string;
}

/** Restauration : format Vmi3 v4, et lecture des sauvegardes Vmi2 v1-v3
 * (champ historique de relevés normalisés) pour migrer les données. */
export function parseBackup(json: string): RestoredBackup {
  const data = JSON.parse(json) as Record<string, unknown>;
  if (data.schema === 'vmi3-backup' && data.version === 4) {
    return {
      importedRecords: Array.isArray(data.importedRecords)
        ? data.importedRecords.filter(isValidRecord) : [],
      historyLines: Array.isArray(data.historyLines)
        ? data.historyLines.filter((l): l is string => typeof l === 'string') : [],
      historyHeader: typeof data.historyHeader === 'string' ? data.historyHeader : null,
      origin: 'sauvegarde Vmi3 v4',
    };
  }
  // Vmi2 : { version: 1|2|3, history: VmiRecord[]-like, ... }
  const history = (data.history ?? data.records) as unknown;
  if (Array.isArray(history)) {
    const records: VmiRecord[] = [];
    for (const item of history as Record<string, unknown>[]) {
      const t = typeof item.t === 'number' ? item.t : null;
      if (t === null) continue;
      const num = (key: string): number | null =>
        typeof item[key] === 'number' ? (item[key] as number) : null;
      records.push({
        t, rawDate: typeof item.rawDate === 'string' ? item.rawDate : isoLocal(t),
        reconstructed: item.fixed === true || item.reconstructed === true,
        event: num('event'), mode: num('mode') ?? num('vmiModeRaw'),
        consRes: num('consRes'), consHydroR: num('consHydroR'), consTmax: num('consTmax'),
        seasonCode: num('seasonCode'), systemStateCode: num('systemStateCode'),
        failureCode: num('failureCode'),
        speedCode: num('speed') ?? num('speedCode'), airflow: num('debit') ?? num('airflow'),
        rpm: num('rpm'), pwm: num('pwm'), volume: num('volume') ?? num('volumeRaw'),
        durationDays: num('d') ?? num('durationDays'),
        filterIndexPct: num('filterIndexPct'), motorPressure: num('motorPressure'),
        outdoorTemp: num('tExt') ?? num('outdoorTemp'),
        probeTemp: num('t1') ?? num('probeTemp'), probeHumidity: num('h1') ?? num('probeHumidity'),
        incomingTemp: num('te') ?? num('incomingTemp'),
        incomingHumidity: num('he') ?? num('incomingHumidity'),
        salonTemp: num('st') ?? num('salonTemp'), salonHumidity: num('sh') ?? num('salonHumidity'),
        source: 'import',
      });
    }
    return {
      importedRecords: records, historyLines: [], historyHeader: null,
      origin: `sauvegarde Vmi2 v${String(data.version ?? '?')} (${records.length} relevés)`,
    };
  }
  throw new Error('Sauvegarde non reconnue (ni Vmi3 v4, ni Vmi2 v1-v3).');
}

/** Diagnostic IA JSON assaini : aucun payload brut, aucune source originale. */
export function aiDiagnostic(
  rows: PreparedRow[], quality: QualityReport, period: PeriodAnalysis,
): string {
  const first = rows[0]?.record;
  const last = rows[rows.length - 1]?.record;
  const doc = {
    schema: 'vmi3-ai-diagnostic',
    version: 1,
    generatedAt: new Date().toISOString(),
    conventions: {
      deltaHa: 'HA salon − HA air entrant (g/m³), positif = air entrant plus sec',
      psychrometry: 'Magnus 17,62/243,12 ; HA = 216,7·e/(T+273,15)',
      mode: 'code mode brut, pas la vitesse manuelle',
      probes: 'P0 sortie résistances supposée, P1 entrée d’air supposée, salon assistant supposé',
      threshold: 'ΔHA ±1 g/m³ = heuristique de l’ordre de l’incertitude des sondes',
    },
    coverage: {
      records: quality.total,
      usablePairs: quality.usablePairs,
      placeholders: quality.placeholders,
      spikes: quality.spikes,
      implausible: quality.implausible,
      fieldCoverage: quality.coverage,
      from: first ? isoLocal(first.t) : null,
      to: last ? isoLocal(last.t) : null,
      reconstructedDates: rows.filter((r) => r.record.reconstructed).length,
    },
    period: {
      medianDeltaHa: period.medianDeltaHa,
      medianSalonRh: period.medianSalonRh,
      dryingHours: period.dryingMs / 3_600_000,
      humidifyingHours: period.humidifyingMs / 3_600_000,
      neutralHours: period.neutralMs / 3_600_000,
      gapHours: period.gapMs / 3_600_000,
      coverage: period.coverage,
      verdict: period.verdict,
    },
  };
  return JSON.stringify(doc, null, 2);
}

/** Rapport texte/Markdown lisible, avec méthode et limites. */
export function textReport(
  _rows: PreparedRow[], quality: QualityReport, period: PeriodAnalysis,
  weeklyStatement: string,
): string {
  const hours = (ms: number): string => (ms / 3_600_000).toFixed(1).replace('.', ',');
  const num = (v: number | null, unit: string, digits = 1): string =>
    v === null ? '—' : `${v.toFixed(digits).replace('.', ',')} ${unit}`;
  return [
    '# Rapport VMI3 — VMI Purevent',
    '',
    `Généré le ${new Date().toLocaleString('fr-FR')}. ${quality.total} relevés, `
      + `${quality.usablePairs} paires hygrométriques exploitables, `
      + `couverture ${period.coverage} sur ${period.days} jour(s).`,
    '',
    '## Hygrométrie',
    '',
    `- ΔHA médian (salon − air entrant) : ${num(period.medianDeltaHa, 'g/m³', 2)}`,
    `- Humidité relative salon médiane : ${num(period.medianSalonRh, '%', 0)}`,
    `- Température salon médiane : ${num(period.medianSalonTemp, '°C')}`,
    `- Régime asséchant : ${hours(period.dryingMs)} h ; humidifiant : `
      + `${hours(period.humidifyingMs)} h ; neutre : ${hours(period.neutralMs)} h ; `
      + `lacunes non extrapolées : ${hours(period.gapMs)} h`,
    `- ${period.verdict}`,
    `- Hebdomadaire : ${weeklyStatement}`,
    '',
    '## Qualité des données',
    '',
    `- Placeholders suspects 20 °C/50 % : ${quality.placeholders}`,
    `- Pics transitoires isolés : ${quality.spikes}`,
    `- Valeurs implausibles exclues par champ : ${quality.implausible}`,
    '',
    '## Méthode et limites',
    '',
    '- Psychrométrie de Magnus ; sous 0 °C, surestimation vs glace documentée.',
    '- Seuil ΔHA ±1 g/m³ : heuristique de l’ordre de l’incertitude des sondes, '
      + 'verdicts en « potentiel », jamais causaux.',
    '- Interpolation entre relevés bornée à 2 h ; les trous ne sont pas extrapolés.',
    '- Sondes P0/P1/salon : étiquettes supposées (sortie résistances, entrée '
      + 'd’air, assistant), non prouvées par le constructeur.',
    '- Énergie ventilateur éventuelle : estimation sur points constructeur, '
      + 'préchauffage exclu, jamais une consommation totale.',
    '',
  ].join('\n');
}
