/**
 * Rapports et exports — repris de Vmi2 après audit :
 * CSV analytique, sauvegarde JSON v7 (lecture Vmi3 v4-v6 et Vmi2 v1-v3),
 * diagnostic IA assaini, rapport texte. Les archives sources originales
 * ne sont incluses dans la sauvegarde que si l'appelant les fournit
 * explicitement (opt-in) et sous un plafond de taille ; dans tous les
 * cas le manifeste `contents` de la sauvegarde dit ce qu'elle contient
 * et ce qu'elle ne contient pas.
 */
import { usableValue, type PreparedRow, type QualityReport } from './quality';
import { PERIOD_VERDICT_THRESHOLDS, type PeriodAnalysis } from './analysis';
import { dedupeRecords, isValidRecord, type VmiRecord } from './records';
import { zipStored } from './zip';
import {
  isClockJournalEntry, CLOCK_JOURNAL_MAX, type ClockJournalEntry,
} from './clock-journal';
import type { AnalysisFloor, TrialThresholds } from './regulation';
import {
  parseDecisionJournal, type DecisionJournal,
} from './decision-journal';
import {
  DELTA_HA_ENTREE_PAR_DEGRE, DELTA_HA_ENTREE_PLANCHER,
  DELTA_HA_SORTIE_PAR_DEGRE, DELTA_HA_SORTIE_PLANCHER,
  MARGE_ENTREE_EXT_C, MARGE_ENTREE_SALON_C,
  SEUIL_ENTREE_HR_SALON_PCT, SEUIL_SORTIE_HR_SALON_PCT,
} from './seuils';

const fr = (value: number | null, digits = 2): string =>
  value === null ? '' : value.toFixed(digits).replace('.', ',');

function isoLocal(t: number): string {
  const d = new Date(t);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Noms CSV des champs que quality.ts peut exclure (colonne qualité). */
const EXCLUDED_FIELD_LABELS: Record<string, string> = {
  salonTemp: 'salon_temp_C', salonHumidity: 'salon_hum_rel_pct',
  incomingTemp: 'entrant_temp_C', incomingHumidity: 'entrant_hum_rel_pct',
  probeTemp: 'sonde_p0_temp_C', probeHumidity: 'sonde_p0_hum_rel_pct',
  outdoorTemp: 'exterieur_temp_C',
};

/**
 * CSV analytique : séparateur ;, virgule décimale, BOM UTF-8, provenance.
 *
 * Choix qualité (audit externe, point 5), cohérent avec les graphiques :
 * les températures/humidités passent par `usableValue` — un relevé
 * placeholder suspect (20 °C/50 %) ou un champ exclu (pic, implausible)
 * donne une cellule vide, jamais la valeur brute présentée comme une
 * mesure. Deux colonnes ajoutées en fin de ligne (compatibilité des
 * lecteurs positionnels existants) disent pourquoi :
 * `qualite_placeholder_suspect` (oui/non) et `champs_exclus_qualite`
 * (noms de colonnes séparés par |, vide si aucun). Les autres champs
 * (débit, mode…) restent exportés mais le flag placeholder les qualifie.
 * Les valeurs brutes restent dans la sauvegarde et les archives sources,
 * pas dans ce CSV d'analyse.
 */
export const ANALYTIC_CSV_SCHEMA_VERSION = 2;

export const ANALYTIC_CSV_COLUMNS = [
  'date_heure', 'salon_temp_C', 'salon_hum_rel_pct', 'salon_hum_abs_g_m3',
  'salon_point_rosee_C', 'entrant_temp_C', 'entrant_hum_rel_pct',
  'entrant_hum_abs_g_m3', 'delta_hum_abs_g_m3', 'sonde_p0_temp_C',
  'sonde_p0_hum_rel_pct', 'exterieur_temp_C', 'mode_brut', 'vitesse_code',
  'debit_m3_h', 'tachy_rpm', 'pwm', 'pression_moteur', 'cons_dp_brut',
  'filtre_compteur_jours', 'prechauffage_taux_pct', 'evenement', 'indice_encrassement_pct',
  'source', 'date_brute_vmi_plus', 'date_reconstruite',
  'qualite_placeholder_suspect', 'champs_exclus_qualite',
  'trmn_C_brut_moyenne_longue_supposee', 'sonde_p0_hum_abs_constructeur_non_utilisee',
  'entrant_hum_abs_constructeur_non_utilisee', 'assistant_attenuation_brute_supposee',
  'assistant_absent_att255', 'version_logicielle_vmi',
  // Schéma v2, ajoutées en fin de ligne pour compatibilité positionnelle.
  'saison_code_brut', 'horodatage_epoch_ms',
] as const;

export function analyticCsv(rows: PreparedRow[]): string {
  const header = ANALYTIC_CSV_COLUMNS.join(';');
  const lines = rows.map((row) => {
    const { record: r, psychro: p } = row;
    return [
      isoLocal(r.t), fr(usableValue(row, 'salonTemp'), 1),
      fr(usableValue(row, 'salonHumidity'), 1), fr(p.haIn),
      fr(p.dewIn, 1), fr(usableValue(row, 'incomingTemp'), 1),
      fr(usableValue(row, 'incomingHumidity'), 1),
      fr(p.haOut), fr(p.deltaHa), fr(usableValue(row, 'probeTemp'), 1),
      fr(usableValue(row, 'probeHumidity'), 1),
      fr(usableValue(row, 'outdoorTemp'), 1), fr(r.mode, 0), fr(r.speedCode, 0),
      fr(r.airflow, 0), fr(r.rpm, 0), fr(r.pwm, 0), fr(r.motorPressure, 1),
      fr(r.consDp, 0), fr(r.filterDays, 0), fr(r.preheatDutyPct, 0), fr(r.event, 0),
      fr(r.filterIndexPct, 0),
      r.source, r.rawDate, r.reconstructed ? 'oui' : 'non',
      row.placeholder ? 'oui' : 'non',
      row.excludedFields.map((f) => EXCLUDED_FIELD_LABELS[f] ?? f).join('|'),
      fr(r.trmnC, 1), fr(r.probeManufacturerHa), fr(r.incomingManufacturerHa),
      fr(r.assistantAttenuation, 0), r.assistantAbsent ? 'oui' : 'non',
      r.softwareVersion ?? '', fr(r.seasonCode, 0), String(r.t),
    ].join(';');
  });
  return `\uFEFF${[header, ...lines].join('\r\n')}\r\n`;
}


export interface AnalyticCsvExportMetadata {
  exportedAt: Date;
  appVersion: string | null;
  appBuild: number | null;
  timeZone: string;
}

const ANALYTIC_CSV_DICTIONARY: Record<
  (typeof ANALYTIC_CSV_COLUMNS)[number], string
> = {
  date_heure: 'Date et heure locales du relevé, format AAAA-MM-JJ hh:mm:ss, sans décalage de fuseau. Voir horodatage_epoch_ms et date_reconstruite.',
  salon_temp_C: 'Température de l’assistant VMI dans la grande entrée, appelée salon dans Vmi3, en °C. Cellule vide si placeholder suspect ou valeur exclue par qualité.',
  salon_hum_rel_pct: 'Humidité relative de l’assistant VMI dans la grande entrée, en %. Cellule vide si placeholder suspect ou valeur exclue par qualité.',
  salon_hum_abs_g_m3: 'Humidité absolue calculée par Vmi3 depuis salon_temp_C et salon_hum_rel_pct, approximation de Magnus, en g/m³.',
  salon_point_rosee_C: 'Point de rosée calculé par Vmi3 depuis la température et l’humidité salon, inversion de Magnus, en °C. Sous 0 °C, point de gelée.',
  entrant_temp_C: 'Température de la sonde P1, entrée d’air avant préchauffage chez Alexis, en °C.',
  entrant_hum_rel_pct: 'Humidité relative de la sonde P1, entrée d’air avant préchauffage chez Alexis, en %.',
  entrant_hum_abs_g_m3: 'Humidité absolue calculée par Vmi3 depuis entrant_temp_C et entrant_hum_rel_pct, approximation de Magnus, en g/m³.',
  delta_hum_abs_g_m3: 'salon_hum_abs_g_m3 moins entrant_hum_abs_g_m3, en g/m³. Positif : l’air entrant est plus sec en absolu que le salon, ventiler assèche en absolu. Négatif : ventiler humidifie en absolu.',
  sonde_p0_temp_C: 'Température de la sonde P0, sortie résistances et air livré chez Alexis, en °C.',
  sonde_p0_hum_rel_pct: 'Humidité relative de la sonde P0, sortie résistances et air livré chez Alexis, en %.',
  exterieur_temp_C: 'Température extérieure rapportée par la VMI, en °C. Chez Alexis, elle égalait entrant_temp_C sur les 2 006 relevés comparables du 11/10 au 19/12/2026 : ne pas la traiter comme une mesure indépendante sans nouvelle preuve.',
  mode_brut: 'Code mode brut choisi par l’utilisateur ou la régulation. Ce n’est ni la vitesse manuelle ni le palier interne. Libellés publics supposés : 1 Eco, 2 Standard, 3 Confort, non confirmés sur le logiciel 6.4.2.',
  vitesse_code: 'Code vitesse brut rapporté par la VMI. Signification exacte inconnue ; ce n’est pas prouvé être le palier interne 1 à 5.',
  debit_m3_h: 'Débit rapporté par la VMI, en m³/h. Débit nominal ou théorique, pas un débit mesuré indépendamment.',
  tachy_rpm: 'Régime moteur rapporté, en tours par minute.',
  pwm: 'Commande moteur PWM brute, échelle pour mille d’après l’en-tête VMI+ PWM 1/1000.',
  pression_moteur: 'Pression moteur rapportée par la VMI. Unité non établie dans la documentation disponible ; valeur brute à comparer seulement à débit comparable.',
  cons_dp_brut: 'Cons Dp brut. Fonction déterministe du débit chez Alexis, pas une mesure ; probable consigne de pression différentielle, unité non établie.',
  filtre_compteur_jours: 'Compteur filtre en jours, établi par corrélation avec la durée de fonctionnement chez Alexis.',
  prechauffage_taux_pct: 'Taux de fonctionnement du préchauffage rapporté, en %.',
  evenement: 'Code événement brut. Chez Alexis : 1 palier, 13 mode, 33 probable programmé ou heure ronde, 20 placeholder, 35 probable relevé hors cycle lié à une activité ou connexion ; déclencheurs non prouvés.',
  indice_encrassement_pct: 'Indice rapporté en %. Chez Alexis il est resté à 90 pendant toute la période observée : ne pas le lire comme un encrassement mesuré ni une progression.',
  source: 'Provenance du relevé dans Vmi3 : ble pour historique Bluetooth, import pour fichier importé.',
  date_brute_vmi_plus: 'Date brute telle que reçue de la VMI ou du fichier source, avant reconstruction éventuelle.',
  date_reconstruite: 'oui si date_heure a été reconstruite parce que l’horloge VMI était fausse ; heure alors approximative. non sinon.',
  qualite_placeholder_suspect: 'oui si le relevé ressemble au placeholder assistant absent, notamment salon 20 °C et 50 % avec atténuation 255 ; les températures et humidités concernées sont alors vides.',
  champs_exclus_qualite: 'Noms des colonnes température ou humidité vidées par le contrôle qualité, séparés par |. Vide si aucun champ exclu.',
  trmn_C_brut_moyenne_longue_supposee: 'TRMN brut en °C. Probable moyenne longue de température entrante ou extérieure, tendance compatible non démontrée, formule et sigle inconnus. Ne pas utiliser comme mesure.',
  sonde_p0_hum_abs_constructeur_non_utilisee: 'Humidité constructeur P0 brute, très probablement en g/kg et non en g/m³ Magnus ; q ou w non tranché, conservée pour trace, non utilisée par Vmi3.',
  entrant_hum_abs_constructeur_non_utilisee: 'Humidité constructeur P1 brute, très probablement en g/kg et non en g/m³ Magnus ; q ou w non tranché, conservée pour trace, non utilisée par Vmi3.',
  assistant_attenuation_brute_supposee: 'Atténuation assistant brute. Valeur 255 : absence de mesure assistant chez Alexis ; autres valeurs probablement atténuation radio, non prouvées.',
  assistant_absent_att255: 'oui si assistant_attenuation_brute_supposee vaut 255, absence de mesure assistant établie chez Alexis. non sinon.',
  version_logicielle_vmi: 'Version logicielle rapportée par la VMI, par exemple 6.4.2 chez Alexis.',
  saison_code_brut: 'Code saison brut. Libellés publics supposés : 0 été, 1 hiver, 2 intersaison, non confirmés sur le logiciel 6.4.2. Sert notamment à la règle de nuit bloquante.',
  horodatage_epoch_ms: 'Horodatage retenu du relevé en millisecondes depuis l’époque Unix UTC. Évite l’ambiguïté de fuseau de date_heure ; si date_reconstruite vaut oui, il reste approximatif.',
};

/**
 * Dictionnaire compagnon du CSV analytique. Il voyage dans le même
 * ZIP que le CSV, avec schéma et version d’application, pour qu’un
 * lecteur futur n’ait pas à deviner les colonnes brutes ou supposées.
 */
export function analyticCsvDictionary(
  rows: PreparedRow[], metadata: AnalyticCsvExportMetadata,
): string {
  const times = rows.map((row) => row.record.t);
  const from = times.length ? new Date(Math.min(...times)).toISOString() : 'inconnu';
  const to = times.length ? new Date(Math.max(...times)).toISOString() : 'inconnu';
  const app = metadata.appVersion === null
    ? 'inconnue (export web ou version native non lue)'
    : `${metadata.appVersion}${metadata.appBuild === null ? '' : `, build Android ${metadata.appBuild}`}`;
  const lines = [
    '# Dictionnaire du CSV analytique Vmi3',
    '',
    `- Fichier décrit : vmi-analytique.csv`,
    `- Schéma CSV : version ${ANALYTIC_CSV_SCHEMA_VERSION}`,
    `- Version d’application : ${app}`,
    `- Exporté le : ${metadata.exportedAt.toISOString()}`,
    `- Fuseau de date_heure : ${metadata.timeZone} ; horodatage_epoch_ms fait foi en UTC`,
    `- Relevés exportés : ${rows.length}, de ${from} à ${to} en UTC`,
    '- Format CSV : UTF-8 avec BOM, séparateur point-virgule, virgule décimale, cellule vide pour valeur absente ou exclue par qualité.',
    '- Les températures et humidités passent par le contrôle qualité Vmi3 : placeholder suspect, pic isolé ou valeur implausible donne une cellule vide, jamais une fausse mesure. Les valeurs brutes restent dans la sauvegarde et les archives sources.',
    '- Les colonnes dites inconnues ou supposées sont conservées pour trace. Ne pas leur inventer une signification.',
    '',
    '| Colonne | Définition |',
    '|---|---|',
    ...ANALYTIC_CSV_COLUMNS.map(
      (column) => `| ${column} | ${ANALYTIC_CSV_DICTIONARY[column]} |`),
    '',
  ];
  return lines.join('\n');
}

export function analyticCsvBundle(
  rows: PreparedRow[], metadata: AnalyticCsvExportMetadata,
): ArrayBuffer {
  return zipStored([
    { name: 'vmi-analytique.csv', content: analyticCsv(rows) },
    {
      name: 'vmi-analytique-dictionnaire.md',
      content: analyticCsvDictionary(rows, metadata),
    },
  ], metadata.exportedAt);
}

/** Archive source originale telle que stockée (voir storage.ts). */
export interface BackupSourceArchive {
  sha256: string;
  fileName: string;
  importedAt: number;
  size: number;
  base64: string;
}

export interface BackupSettings {
  thresholds: TrialThresholds;
  analysisFloor: AnalysisFloor;
  clockJournal: ClockJournalEntry[];
}

/**
 * Bornes de sauvegarde/restauration. Le JSON exporté vise 30 Mio pour
 * garder une marge sous la limite native de partage (32 Mio décodés) :
 * les archives sont incluses partiellement, dans l'ordre fourni, et
 * chaque exclusion est chiffrée dans le manifeste. À la restauration,
 * 40 Mio laisse relire une sauvegarde web un peu plus grosse sans
 * charger un fichier arbitraire en mémoire.
 */
export const BACKUP_MAX_JSON_BYTES = 30 * 1024 * 1024;
export const BACKUP_MAX_FILE_BYTES = 40 * 1024 * 1024;
export const BACKUP_SOURCE_ARCHIVES_MAX_BYTES = 20 * 1024 * 1024;
export const BACKUP_LIMITS = {
  importedRecords: 200_000,
  historyRows: 200_000,
  sourceArchives: 1_000,
  historyLineChars: 10_000,
  fileNameChars: 512,
  decisionExecutions: 20_000,
  decisionLines: 100_000,
  excludedMessages: 50,
  excludedMessageChars: 2_000,
} as const;
const BACKUP_SOURCE_ARCHIVES_MAX_BASE64 =
  Math.ceil(BACKUP_SOURCE_ARCHIVES_MAX_BYTES / 3) * 4;

const ARCHIVES_NOT_INCLUDED = 'Archives sources originales (fichiers CSV/XLSX importés) '
  + 'non incluses dans cette sauvegarde : les relevés importés en sont extraits et '
  + 'inclus, mais les fichiers d’origine restent uniquement dans l’app '
  + '(retéléchargeables depuis l’onglet Historique et Données tant qu’ils y sont).';
const SETTINGS_NOT_INCLUDED = 'Réglages non inclus dans cette sauvegarde : seuils, '
  + 'plancher d’analyse et journal de décalage d’horloge restent uniquement '
  + 'dans l’application actuelle.';
const DECISION_JOURNAL_NOT_INCLUDED = 'Journal des décisions non inclus dans '
  + 'cette sauvegarde : les annonces de programme journalisées restent '
  + 'uniquement dans l’application actuelle.';

export interface BackupContents {
  importedRecords: number;
  historyLines: number;
  sourceArchives: number;
  sourceArchivesExcluded: number;
  sourceArchivesExcludedBytes: number;
  settingsIncluded: boolean;
  decisionJournalExecutions: number;
  decisionJournalLines: number;
  /** Ce que la sauvegarde ne contient pas, en clair. */
  excluded: string[];
}

export interface BackupHistoryRow {
  line: string;
  partial: boolean;
  abandoned?: boolean;
}

export interface BackupV7 {
  schema: 'vmi3-backup';
  version: 7;
  exportedAt: string;
  importedRecords: VmiRecord[];
  historyLines: string[];
  historyRows: BackupHistoryRow[];
  historyHeader: string | null;
  sourceArchives: BackupSourceArchive[];
  settings: BackupSettings | null;
  decisionJournal: DecisionJournal | null;
  contents: BackupContents;
}
/** Ancien nom conservé pour les appelants/tests existants. */
export type BackupV6 = BackupV7;
export type BackupV4 = BackupV7;

const mib = (bytes: number): string =>
  (bytes / (1024 * 1024)).toFixed(1).replace('.', ',');

/**
 * Sauvegarde manuelle v7. `sourceArchives` : fournir les archives pour
 * les inclure partiellement sous le budget JSON, `[]` s'il n'y en a
 * aucune, ou omettre le paramètre si l'appelant ne les a pas chargées.
 * `settings` suit la même logique : inclus seulement si fourni.
 * Relevés et lignes d'historique sont dédupliqués (doublons exacts).
 */
export function makeBackup(
  importedRecords: VmiRecord[],
  historyInput: (string | BackupHistoryRow)[],
  historyHeader: string | null,
  sourceArchives?: BackupSourceArchive[],
  settings?: BackupSettings | null,
  extraExcluded: string[] = [],
  decisionJournal?: DecisionJournal | null,
): BackupV7 {
  const records = dedupeRecords(importedRecords).records;
  const byLine = new Map<string, BackupHistoryRow>();
  for (const item of historyInput) {
    const row = typeof item === 'string'
      ? { line: item, partial: true } : item;
    const existing = byLine.get(row.line);
    if (!existing || (existing.partial && !row.partial)) byLine.set(row.line, row);
  }
  const historyRows = [...byLine.values()];
  const lines = historyRows.map((r) => r.line);
  const excluded: string[] = [...extraExcluded];
  const includedSettings = settings ? {
    thresholds: { ...settings.thresholds },
    analysisFloor: { ...settings.analysisFloor },
    clockJournal: settings.clockJournal.slice(-CLOCK_JOURNAL_MAX),
  } : null;
  if (!includedSettings) excluded.push(SETTINGS_NOT_INCLUDED);
  const includedJournal = decisionJournal
    ? parseDecisionJournal(decisionJournal).journal : null;
  if (!includedJournal) excluded.push(DECISION_JOURNAL_NOT_INCLUDED);

  const base: BackupV7 = {
    schema: 'vmi3-backup', version: 7, exportedAt: new Date().toISOString(),
    importedRecords: records, historyLines: lines, historyRows, historyHeader,
    sourceArchives: [], settings: includedSettings,
    decisionJournal: includedJournal,
    contents: {
      importedRecords: records.length, historyLines: lines.length,
      sourceArchives: 0, sourceArchivesExcluded: 0,
      sourceArchivesExcludedBytes: 0,
      settingsIncluded: includedSettings !== null,
      decisionJournalExecutions: includedJournal?.executions.length ?? 0,
      decisionJournalLines: includedJournal?.lines.length ?? 0,
      excluded,
    },
  };

  if (sourceArchives === undefined) {
    excluded.push(ARCHIVES_NOT_INCLUDED);
    return base;
  }

  // Budget réel du JSON indenté tel qu'exporté par l'interface. On
  // réserve la place du manifeste final et de chaque objet archive.
  const baseBytes = new TextEncoder().encode(JSON.stringify(base, null, 2)).length;
  let archiveBudget = Math.max(0, BACKUP_MAX_JSON_BYTES - baseBytes - 4096);
  archiveBudget = Math.min(archiveBudget, BACKUP_SOURCE_ARCHIVES_MAX_BASE64);
  const archives: BackupSourceArchive[] = [];
  const excludedArchives: BackupSourceArchive[] = [];
  for (const archive of sourceArchives) {
    const serialized = JSON.stringify(archive, null, 2).length + 16;
    if (serialized <= archiveBudget) {
      archives.push(archive);
      archiveBudget -= serialized;
    } else {
      excludedArchives.push(archive);
    }
  }
  if (excludedArchives.length > 0) {
    const bytes = excludedArchives.reduce((sum, a) => sum + a.size, 0);
    excluded.push(`Archives sources originales exclues pour garder la sauvegarde `
      + `partageable : ${excludedArchives.length} fichier(s), ${mib(bytes)} Mio `
      + `d’originaux. ${archives.length} archive(s) incluse(s). Les relevés importés `
      + 'sont inclus ; retélécharge les originaux exclus depuis Historique et Données si besoin.');
  }
  base.sourceArchives = archives;
  base.contents.sourceArchives = archives.length;
  base.contents.sourceArchivesExcluded = excludedArchives.length;
  base.contents.sourceArchivesExcludedBytes =
    excludedArchives.reduce((sum, a) => sum + a.size, 0);
  return base;
}

export interface BackupRestoreReport {
  declared: {
    importedRecords: number | null;
    historyLines: number | null;
    sourceArchives: number | null;
    settingsIncluded: boolean | null;
    decisionJournalLines: number | null;
  };
  rejected: {
    importedRecords: number;
    historyRows: number;
    sourceArchives: number;
    settings: number;
    decisionJournal: number;
  };
  duplicates: { importedRecords: number; historyRows: number };
  manifestDiscrepancies: string[];
  sectionsNotRestored: string[];
}

export interface RestoredBackup {
  importedRecords: VmiRecord[];
  historyLines: string[];
  historyRows: BackupHistoryRow[];
  historyHeader: string | null;
  /** Archives candidates : SHA-256 encore à recalculer avant écriture. */
  sourceArchives: BackupSourceArchive[];
  settings: BackupSettings | null;
  /** Journal des décisions à fusionner (jamais remplacer le local). */
  decisionJournal: DecisionJournal;
  /** Ce que la sauvegarde déclare ne pas contenir (manifeste). */
  excluded: string[];
  origin: string;
  report: BackupRestoreReport;
}

const emptyReport = (): BackupRestoreReport => ({
  declared: {
    importedRecords: null, historyLines: null,
    sourceArchives: null, settingsIncluded: null, decisionJournalLines: null,
  },
  rejected: {
    importedRecords: 0, historyRows: 0, sourceArchives: 0, settings: 0,
    decisionJournal: 0,
  },
  duplicates: { importedRecords: 0, historyRows: 0 },
  manifestDiscrepancies: [], sectionsNotRestored: [],
});

function assertCount(value: unknown, label: string, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`Sauvegarde illisible : ${label} n’est pas une liste.`);
  if (value.length > max) {
    throw new Error(`Sauvegarde refusée : ${label} contient ${value.length} entrées, `
      + `au-delà de la limite de sécurité de ${max}.`);
  }
  return value;
}

function decodedBase64Size(base64: string): number | null {
  if (base64.length % 4 !== 0) return null;
  let padding = 0;
  for (let i = 0; i < base64.length; i++) {
    const code = base64.charCodeAt(i);
    const isAlphaNum = (code >= 65 && code <= 90)
      || (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (code === 61) { // =
      padding++;
      if (padding > 2 || i < base64.length - 2) return null;
    } else if (padding > 0 || !(isAlphaNum || code === 43 || code === 47)) {
      return null;
    }
  }
  return base64.length / 4 * 3 - padding;
}

function validSourceArchives(
  value: unknown, report: BackupRestoreReport,
): BackupSourceArchive[] {
  const items = assertCount(value, 'archives sources', BACKUP_LIMITS.sourceArchives);
  const archives: BackupSourceArchive[] = [];
  let base64Chars = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') { report.rejected.sourceArchives++; continue; }
    const record = item as Record<string, unknown>;
    const { sha256, fileName, size } = record;
    const base64 = typeof record.base64 === 'string' ? record.base64 : record.contentBase64;
    const importedAt = typeof record.importedAt === 'number'
      ? record.importedAt
      : typeof record.importedAt === 'string' ? Date.parse(record.importedAt) : NaN;
    const decodedSize = typeof base64 === 'string' ? decodedBase64Size(base64) : null;
    if (typeof sha256 !== 'string' || sha256 === '' || sha256.length > 128
      || typeof fileName !== 'string' || fileName.length > BACKUP_LIMITS.fileNameChars
      || !Number.isFinite(importedAt)
      || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0
      || typeof base64 !== 'string' || decodedSize === null || decodedSize !== size
      || base64Chars + base64.length > BACKUP_SOURCE_ARCHIVES_MAX_BASE64) {
      report.rejected.sourceArchives++;
      continue;
    }
    base64Chars += base64.length;
    archives.push({ sha256, fileName, importedAt, size, base64 });
  }
  return archives;
}

function validSettings(value: unknown, report: BackupRestoreReport): BackupSettings | null {
  if (!value || typeof value !== 'object') { report.rejected.settings++; return null; }
  const raw = value as Record<string, unknown>;
  const thresholds = raw.thresholds as Record<string, unknown> | undefined;
  const floor = raw.analysisFloor as Record<string, unknown> | undefined;
  const journal = raw.clockJournal;
  const thresholdKeys: (keyof TrialThresholds)[] = [
    'minOutdoorTempC', 'minSalonTempC', 'maxSalonRhPct',
    'maxIncomingRhPct', 'mode3DeltaHa',
  ];
  if (!thresholds || thresholdKeys.some((key) =>
    typeof thresholds[key] !== 'number' || !Number.isFinite(thresholds[key]))
    || !floor || typeof floor.enabled !== 'boolean'
    || typeof floor.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(floor.date)
    || !Array.isArray(journal) || journal.length > CLOCK_JOURNAL_MAX
    || journal.some((entry) => !isClockJournalEntry(entry)
      || entry.rawDate.length > 128)) {
    report.rejected.settings++;
    return null;
  }
  return {
    thresholds: Object.fromEntries(
      thresholdKeys.map((key) => [key, thresholds[key]])) as unknown as TrialThresholds,
    analysisFloor: { enabled: floor.enabled, date: floor.date },
    clockJournal: journal as ClockJournalEntry[],
  };
}

function declaredCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : null;
}

function compareManifest(
  report: BackupRestoreReport, label: string,
  declared: number | null, retained: number,
): void {
  if (declared !== null && declared !== retained) {
    report.manifestDiscrepancies.push(
      `${label} : manifeste ${declared}, entrées retenues ${retained}`);
  }
}

/**
 * Restauration bornée : Vmi3 v4-v7, et lecture des sauvegardes Vmi2
 * v1-v3 pour migration. Les archives rendues restent candidates tant
 * que l'appelant n'a pas recalculé leur SHA-256 avant écriture.
 */
export function parseBackup(json: string): RestoredBackup {
  if (json.length > BACKUP_MAX_FILE_BYTES) {
    throw new Error(`Sauvegarde refusée : fichier de plus de `
      + `${BACKUP_MAX_FILE_BYTES / (1024 * 1024)} Mio.`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch {
    throw new Error('Sauvegarde illisible : JSON invalide.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Sauvegarde non reconnue (ni Vmi3 v4-v7, ni Vmi2 v1-v3).');
  }
  const data = parsed as Record<string, unknown>;
  const report = emptyReport();

  if (data.schema === 'vmi3-backup'
    && (data.version === 4 || data.version === 5 || data.version === 6
      || data.version === 7)) {
    const rawRecords = assertCount(
      data.importedRecords, 'relevés importés', BACKUP_LIMITS.importedRecords);
    const validRecords = rawRecords.filter(isValidRecord);
    report.rejected.importedRecords = rawRecords.length - validRecords.length;
    const importedRecords = dedupeRecords(validRecords).records;
    report.duplicates.importedRecords = validRecords.length - importedRecords.length;

    const rawHistoryRows = assertCount(
      data.historyRows, 'lignes d’historique', BACKUP_LIMITS.historyRows);
    const rawHistoryLines = assertCount(
      data.historyLines, 'lignes d’historique', BACKUP_LIMITS.historyRows);
    const rows = new Map<string, BackupHistoryRow>();
    let historyCandidates = 0;
    for (const item of rawHistoryRows) {
      const row = item as Record<string, unknown> | null;
      if (!row || typeof row.line !== 'string'
        || row.line.length > BACKUP_LIMITS.historyLineChars) {
        report.rejected.historyRows++;
        continue;
      }
      historyCandidates++;
      rows.set(row.line, {
        line: row.line, partial: row.partial === true,
        ...(row.partial === true && row.abandoned === true
          ? { abandoned: true } : {}),
      });
    }
    for (const line of rawHistoryLines) {
      if (typeof line !== 'string' || line.length > BACKUP_LIMITS.historyLineChars) {
        report.rejected.historyRows++;
        continue;
      }
      historyCandidates++;
      if (!rows.has(line)) rows.set(line, { line, partial: true });
    }
    const historyRows = [...rows.values()];
    report.duplicates.historyRows = Math.max(0, historyCandidates - historyRows.length);

    const sourceArchives = validSourceArchives(data.sourceArchives, report);
    const contents = data.contents as Record<string, unknown> | undefined;
    report.declared.importedRecords = declaredCount(contents?.importedRecords);
    report.declared.historyLines = declaredCount(contents?.historyLines);
    report.declared.sourceArchives = declaredCount(contents?.sourceArchives);
    report.declared.settingsIncluded =
      typeof contents?.settingsIncluded === 'boolean' ? contents.settingsIncluded : null;
    compareManifest(report, 'relevés importés',
      report.declared.importedRecords, importedRecords.length);
    compareManifest(report, 'lignes d’historique',
      report.declared.historyLines, historyRows.length);
    compareManifest(report, 'archives sources',
      report.declared.sourceArchives, sourceArchives.length);

    const declaredExcluded = Array.isArray(contents?.excluded)
      ? contents.excluded
        .filter((line): line is string => typeof line === 'string')
        .slice(0, BACKUP_LIMITS.excludedMessages)
        .map((line) => line.slice(0, BACKUP_LIMITS.excludedMessageChars))
      : [];
    const settings = (data.version === 6 || data.version === 7)
      && data.settings !== null
      && data.settings !== undefined
      ? validSettings(data.settings, report) : null;
    if (report.declared.settingsIncluded === true && settings === null) {
      report.manifestDiscrepancies.push(
        'réglages : manifeste inclus, section absente ou invalide');
      report.sectionsNotRestored.push('réglages');
    }
    if (report.declared.settingsIncluded === false && settings !== null) {
      report.manifestDiscrepancies.push(
        'réglages : manifeste exclus, section pourtant présente');
    }
    const excluded = [...declaredExcluded];
    if (settings === null && !excluded.some((line) => line.includes('Réglages'))) {
      excluded.push(data.version >= 6
        ? SETTINGS_NOT_INCLUDED
        : 'Réglages absents de cette ancienne sauvegarde : seuils, plancher '
          + 'd’analyse et journal de décalage d’horloge ne sont pas restaurés.');
      report.sectionsNotRestored.push('réglages');
    }
    if (sourceArchives.length === 0
      && !excluded.some((line) => line.includes('Archives sources'))) {
      excluded.push(ARCHIVES_NOT_INCLUDED);
    }
    // Journal des décisions (v7) : borné, invalides écartées et
    // comptées, fusionné par l'appelant sans jamais remplacer le
    // journal local. Absent des anciennes sauvegardes : dit, pas tu.
    let decisionJournal: DecisionJournal = { executions: [], lines: [] };
    const rawJournal = data.decisionJournal as Record<string, unknown> | null;
    if (rawJournal && typeof rawJournal === 'object') {
      assertCount(rawJournal.executions, 'exécutions du journal des décisions',
        BACKUP_LIMITS.decisionExecutions);
      assertCount(rawJournal.lines, 'lignes du journal des décisions',
        BACKUP_LIMITS.decisionLines);
      const parsedJournal = parseDecisionJournal(rawJournal);
      decisionJournal = parsedJournal.journal;
      report.rejected.decisionJournal = parsedJournal.discarded;
    }
    report.declared.decisionJournalLines =
      declaredCount(contents?.decisionJournalLines);
    compareManifest(report, 'lignes du journal des décisions',
      report.declared.decisionJournalLines, decisionJournal.lines.length);
    if (!rawJournal
      && !excluded.some((line) => line.includes('Journal des décisions'))) {
      excluded.push(DECISION_JOURNAL_NOT_INCLUDED);
      report.sectionsNotRestored.push('journal des décisions');
    }
    return {
      decisionJournal,
      importedRecords,
      historyLines: historyRows.map((row) => row.line),
      historyRows,
      historyHeader: typeof data.historyHeader === 'string'
        && data.historyHeader.length <= BACKUP_LIMITS.historyLineChars
        ? data.historyHeader : null,
      sourceArchives, settings, excluded,
      origin: `sauvegarde Vmi3 v${data.version}`,
      report,
    };
  }

  const history = (data.history ?? data.records ?? data.hist) as unknown;
  if (Array.isArray(history)) {
    const rawHistory = assertCount(history, 'relevés Vmi2', BACKUP_LIMITS.importedRecords);
    const records: VmiRecord[] = [];
    let factoryTest = 0;
    for (const rawItem of rawHistory) {
      if (!rawItem || typeof rawItem !== 'object') {
        report.rejected.importedRecords++;
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      const t = typeof item.t === 'number' && Number.isFinite(item.t) ? item.t : null;
      if (t === null) { report.rejected.importedRecords++; continue; }
      if (item.factoryTest === true) { factoryTest++; continue; }
      const num = (...keys: string[]): number | null => {
        for (const key of keys) {
          if (typeof item[key] === 'number' && Number.isFinite(item[key])) {
            return item[key] as number;
          }
        }
        return null;
      };
      const rawDate = typeof item.rawDate === 'string' ? item.rawDate
        : typeof item.rk === 'string' ? item.rk : isoLocal(t);
      if (rawDate.length > 128) { report.rejected.importedRecords++; continue; }
      records.push({
        t, rawDate,
        reconstructed: item.fixed === true || item.reconstructed === true,
        event: num('event', 'eventRaw'), mode: num('mode', 'vmiModeRaw'),
        consRes: num('consRes', 'consResRaw'),
        consHydroR: num('consHydroR', 'consHydroRRaw'),
        consTmax: num('consTmax', 'consTmaxRaw'),
        seasonCode: num('seasonCode', 'seasonRaw'),
        systemStateCode: num('systemStateCode', 'systemStateRaw'),
        failureCode: num('failureCode', 'failureRaw'),
        speedCode: num('speed', 'speedCode', 'vmiSpeedRaw'),
        airflow: num('debit', 'airflow'),
        rpm: num('rpm'), pwm: num('pwm', 'vmiPwmRaw'),
        volume: num('volume', 'volumeRaw'),
        durationDays: num('d', 'durationDays'),
        filterIndexPct: num('filterIndexPct'),
        motorPressure: num('motorPressure', 'motorPressureRaw'),
        filterDays: num('filterDays', 'fil'),
        consDp: num('consDp', 'consDpRaw'),
        preheatDutyPct: num('preheatDutyPct', 'operatingPctRaw'),
        bypassPosition: num('bypassPosition'), trmnC: num('trmnC'),
        probeManufacturerHa: num('probeManufacturerHa', 'vmiAbsP0'),
        incomingManufacturerHa: num('incomingManufacturerHa', 'vmiAbsP1'),
        assistantAttenuation: num('assistantAttenuation'),
        assistantAbsent: item.assistantAbsent === true,
        softwareVersion: typeof item.softwareVersion === 'string'
          && item.softwareVersion.length <= 64 ? item.softwareVersion : null,
        outdoorTemp: num('tExt', 'outdoorTemp'),
        probeTemp: num('t1', 'probeTemp'), probeHumidity: num('h1', 'probeHumidity'),
        incomingTemp: num('te', 'incomingTemp'),
        incomingHumidity: num('he', 'incomingHumidity'),
        salonTemp: num('st', 'salonTemp'), salonHumidity: num('sh', 'salonHumidity'),
        source: 'import',
      });
    }
    const importedRecords = dedupeRecords(records).records;
    report.duplicates.importedRecords = records.length - importedRecords.length;
    const sourceArchives = validSourceArchives(data.sourceArchives, report);
    const excluded: string[] = [
      'Réglages absents de cette ancienne sauvegarde Vmi2 : seuils, plancher '
      + 'd’analyse et journal de décalage d’horloge ne sont pas restaurés.',
    ];
    report.sectionsNotRestored.push('réglages');
    if (sourceArchives.length === 0) excluded.push(ARCHIVES_NOT_INCLUDED);
    if (factoryTest > 0) {
      excluded.push(`${factoryTest} relevé(s) factoryTest (marqués par Vmi2 sur `
        + 'date brute avant installation, horloge fausse comprise : pas '
        + 'forcément des essais d’usine) non migré(s) ; '
        + 'les archives sources conservées gardent les fichiers originaux.');
      report.sectionsNotRestored.push(`${factoryTest} relevé(s) factoryTest`);
    }
    const notMigrated = ['live', 'stateTelemetry', 'meta']
      .filter((key) => data[key] !== undefined
        && (!Array.isArray(data[key]) || (data[key] as unknown[]).length > 0));
    if (notMigrated.length > 0) {
      excluded.push(`Sections ${notMigrated.join(', ')} de l’ancienne sauvegarde `
        + 'non migrées (pas d’équivalent Vmi3) ; elles restent dans le fichier d’origine.');
      report.sectionsNotRestored.push(...notMigrated);
    }
    excluded.push(DECISION_JOURNAL_NOT_INCLUDED);
    report.sectionsNotRestored.push('journal des décisions');
    return {
      decisionJournal: { executions: [], lines: [] },
      importedRecords, historyLines: [], historyRows: [], historyHeader: null,
      sourceArchives, settings: null, excluded,
      origin: `sauvegarde Vmi2 v${String(data.version ?? '?')} (${importedRecords.length} relevés)`,
      report,
    };
  }
  throw new Error('Sauvegarde non reconnue (ni Vmi3 v4-v7, ni Vmi2 v1-v3).');
}

/** Doublons exacts hors relevés d’événement (event non nul exclu). */
function realDuplicates(rows: PreparedRow[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const { record: r } of rows) {
    if (r.event !== null && r.event !== 0) continue;
    const key = [r.t, r.mode, r.speedCode, r.airflow, r.salonTemp,
      r.salonHumidity, r.incomingTemp, r.incomingHumidity].join('|');
    if (seen.has(key)) duplicates++;
    else seen.add(key);
  }
  return duplicates;
}

/** Diagnostic IA JSON assaini : aucun payload brut, aucune source originale. */
export function aiDiagnostic(
  rows: PreparedRow[], quality: QualityReport, period: PeriodAnalysis,
  now = Date.now(),
): string {
  const first = rows[0]?.record;
  const last = rows[rows.length - 1]?.record;
  const futureCapped = last !== undefined && last.t > now;
  const doc = {
    schema: 'vmi3-ai-diagnostic',
    version: 2,
    generatedAt: new Date().toISOString(),
    conventions: {
      deltaHa: 'HA salon − HA air entrant (g/m³), positif = air entrant plus sec ; « franchement plus sec » = ΔHA > +1 g/m³, « franchement plus humide » = ΔHA < −1 g/m³',
      psychrometry: 'Magnus eau 17,62/243,12, glace sous 0 °C 21,875/265,5 ; HA = 216,7·e/(T+273,15)',
      modePalierDebit: 'Mode, palier interne et débit nominal sont trois notions distinctes. Le mode est le code brut ; chaque mode comporte 5 paliers internes. Mode 0 = arrêt, supposé, non observé sur cette installation. Débit nominal ou théorique, pas mesuré.',
      modeComparison: 'Comparaison entre modes descriptive seulement. Météo, occupation et chauffes ne sont pas neutralisées. Ne pas conclure qu’un mode assèche mieux sans paires comparables définies.',
      verdict: 'Le verdict décrit l’air apporté par la VMI, pas l’état d’humidité de la maison (poêle, murs et occupation comptent aussi).',
      denominators: 'Parts de séchage, d’humidification et de neutre sur le temps couvert ; shareAbove50 et shareAbove65 portent sur le temps couvert de la sonde salon, shareAbove95 sur le temps couvert de la sonde air entrant, seuils inclusifs (≥) ; byMode.records compte tous les relevés du mode, placeholders inclus, alors que heures et médianes portent sur les segments exploitables ; gapShare sur la période couverte + lacunes ; reconstructedShare sur les relevés de la tranche. Percentiles et médianes pondérés par la durée des sous-segments interpolés (valeur au milieu), trous > 2 h exclus ; nominalAirflowMedian est une médiane de relevés, unique exception à la pondération par la durée.',
      placeholders: 'Les placeholders suspects sont des relevés, distincts des lacunes qui sont des durées sans extrapolation.',
      realDuplicates: 'Même horodatage et mêmes mode, palier, débit nominal, températures et humidités salon/entrant ; relevés avec event non nul exclus, car événement, changement de mode et mise à l’heure ne sont pas distinguables de façon fiable dans les champs préparés.',
      probes: 'P0 sortie résistances et P1 entrée d’air documentées selon documentation publique EnOcean, non confirmé sur firmware 6.4.2 ; salon assistant supposé',
      threshold: 'ΔHA ±1 g/m³ = heuristique de l’ordre de l’incertitude des sondes',
    },
    thresholds: { ...PERIOD_VERDICT_THRESHOLDS },
    coverage: {
      records: quality.total,
      usablePairs: quality.usablePairs,
      placeholders: quality.placeholders,
      spikes: quality.spikes,
      implausible: quality.implausible,
      fieldCoverage: quality.coverage,
      from: first ? isoLocal(first.t) : null,
      to: last ? isoLocal(Math.min(last.t, now)) : null,
      toRawTimestamp: futureCapped && last ? isoLocal(last.t) : null,
      futureTimestampCapped: futureCapped,
      reconstructedDates: rows.filter((r) => r.record.reconstructed).length,
      realDuplicates: realDuplicates(rows),
    },
    period: {
      medianDeltaHa: period.medianDeltaHa,
      medianSalonRh: period.medianSalonRh,
      dryingHours: period.dryingMs / 3_600_000,
      humidifyingHours: period.humidifyingMs / 3_600_000,
      neutralHours: period.neutralMs / 3_600_000,
      gapHours: period.gapMs / 3_600_000,
      dryingShare: period.dryingShare ?? null,
      humidifyingShare: period.humidifyingShare ?? null,
      neutralShare: period.neutralShare ?? null,
      gapShare: period.gapShare ?? null,
      coverage: period.coverage,
      verdict: period.verdict,
      verdictCode: period.verdictCode ?? null,
      marginWeak: period.marginWeak ?? null,
      indicative: period.indicative ?? null,
    },
    deltaHa: period.deltaHa ?? null,
    salonRh: period.salonRh ?? null,
    incomingRh: period.incomingRh ?? null,
    byTimeBand: period.byTimeBand ?? [],
    byMode: period.byMode ?? [],
  };
  return JSON.stringify(doc, null, 2);
}

/**
 * Rapport humain lisible dans l’application comme en texte exporté.
 * Il ne reprend que les calculs déjà fournis : aucun programme, aucun
 * verdict frais et aucune signification supposée de code ne sont fabriqués.
 */
export function textReport(
  rows: PreparedRow[], quality: QualityReport, period: PeriodAnalysis,
  weeklyStatement: string, now = Date.now(),
  options: { thresholds?: TrialThresholds } = {},
): string {
  const sorted = [...rows].sort((a, b) => a.record.t - b.record.t);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const lastRecord = last?.record;
  const future = lastRecord !== undefined && lastRecord.t > now;
  const frNum = (value: number, digits = 1): string =>
    value.toFixed(digits).replace('.', ',');
  const signed = (value: number | null, unit: string, digits = 2): string =>
    value === null ? '—'
      : `${value > 0 ? '+' : ''}${frNum(value, digits)} ${unit}`;
  const num = (value: number | null | undefined, unit: string, digits = 1): string =>
    value === null || value === undefined ? '—' : `${frNum(value, digits)} ${unit}`;
  const pct = (share: number | null | undefined): string =>
    share === null || share === undefined ? '—' : `${Math.round(share * 100)} %`;
  const hours = (ms: number): string => frNum(ms / 3_600_000, 1);
  const dateTime = (t: number): string => new Date(t).toLocaleString('fr-FR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
  const age = (): string => {
    if (!lastRecord) return 'aucun relevé';
    if (future) return 'horodatage dans le futur, âge non calculé';
    const minutes = Math.max(0, Math.round((now - lastRecord.t) / 60_000));
    if (minutes < 60) return `il y a ${minutes} min`;
    if (minutes < 48 * 60) return `il y a ${frNum(minutes / 60, 1)} h`;
    return `il y a ${frNum(minutes / (24 * 60), 1)} jour(s)`;
  };
  const range = first && lastRecord
    ? `${dateTime(first.record.t)} → ${dateTime(Math.min(lastRecord.t, now))}`
    : 'aucune période couverte';
  const reconstructed = sorted.filter((row) => row.record.reconstructed).length;
  const eventCounts = new Map<number, number>();
  for (const row of sorted) {
    if (row.record.event !== null) {
      eventCounts.set(row.record.event, (eventCounts.get(row.record.event) ?? 0) + 1);
    }
  }
  const eventSummary = [...eventCounts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([code, count]) => `${code} (${count})`)
    .join(', ');

  const delta = period.deltaHa;
  const salonRh = period.salonRh;
  const bandLabels = {
    night: 'Nuit (22 h–6 h)', morning: 'Matin (6 h–12 h)',
    afternoon: 'Après-midi (12 h–18 h)', evening: 'Soir (18 h–22 h)',
  } as const;
  const bandLines = (period.byTimeBand ?? [])
    .filter((band) => band.hours > 0)
    .map((band) => `- ${bandLabels[band.band]} : ${frNum(band.hours, 1)} h couvertes ; `
      + `ΔHA médian pondéré ${signed(band.medianDeltaHa, 'g/m³')} ; `
      + `HR salon médiane pondérée ${num(band.medianSalonRh, '%', 0)} ; `
      + `air franchement plus sec ${pct(band.dryingShare)} du temps couvert`
      + `${band.reconstructedShare ? ` ; dates reconstruites ${pct(band.reconstructedShare)} des relevés de la tranche` : ''}.`);
  const modeLines = (period.byMode ?? []).map((mode) => {
    const paliers = mode.paliers.length
      ? ` ; paliers internes relevés : ${mode.paliers
        .map((palier) => `${palier.palier} (${frNum(palier.hours, 1)} h)`)
        .join(', ')}`
      : '';
    return `- Mode brut ${mode.mode} : ${mode.records} relevé(s), `
      + `${frNum(mode.hours, 1)} h exploitables ; ΔHA médian pondéré `
      + `${signed(mode.medianDeltaHa, 'g/m³')} ; débit nominal médian des relevés `
      + `${num(mode.nominalAirflowMedian, 'm³/h', 0)} (nominal, pas mesuré)${paliers}.`;
  });

  const attention: string[] = [];
  if (period.coverage === 'faible') {
    attention.push('la couverture est faible, donc les conclusions restent limitées');
  }
  if (period.marginWeak) {
    attention.push('la marge du ΔHA médian est faible au regard du seuil de ±1 g/m³');
  }
  if ((period.gapShare ?? 0) > 0.2) {
    attention.push(`les lacunes représentent ${pct(period.gapShare)} de la période couverte`);
  }
  if ((period.humidifyingShare ?? 0) >= 0.1) {
    attention.push(`l’air entrant est franchement plus humide ${pct(period.humidifyingShare)} du temps couvert`);
  }
  if ((salonRh?.shareAbove65 ?? 0) > 0) {
    attention.push(`l’HR salon dépasse 65 % pendant ${pct(salonRh?.shareAbove65)} du temps couvert par cette sonde`);
  }
  if (lastRecord && !future && now - lastRecord.t > 26 * 3_600_000) {
    attention.push(`le dernier relevé date de ${age()}, donc ce rapport ne décrit pas l’état actuel`);
  }
  if (future) {
    attention.push('le dernier horodatage est reconstruit dans le futur et reste approximatif');
  }
  if (quality.placeholders > 0 || quality.spikes > 0 || quality.implausible > 0) {
    attention.push('des relevés ou champs ont été exclus par le contrôle qualité, voir le détail ci-dessous');
  }
  const positive = period.verdictCode === 'drying'
    ? 'Sur la période, l’air apporté a le plus souvent été plus sec que l’air du salon.'
    : period.verdictCode === 'humidifying'
      ? 'Sur la période, l’air apporté a le plus souvent été plus humide que l’air du salon.'
      : period.verdictCode === 'mixed'
        ? 'Sur la période, l’air apporté a été tantôt plus sec, tantôt plus humide ou proche du salon.'
        : 'Les données fournies ne suffisent pas à dégager un régime dominant.';
  const thresholds = options.thresholds;
  const thresholdLine = thresholds
    ? `Seuils mode 2 en vigueur au moment du rapport : entrée si HR salon ≥ `
      + `${SEUIL_ENTREE_HR_SALON_PCT} %, salon ≥ ${frNum(thresholds.minSalonTempC + MARGE_ENTREE_SALON_C)} °C, `
      + `air entrant P1 ≥ ${frNum(thresholds.minOutdoorTempC + MARGE_ENTREE_EXT_C)} °C et `
      + `ΔHA ≥ max(${frNum(DELTA_HA_ENTREE_PLANCHER)} ; ${frNum(DELTA_HA_ENTREE_PAR_DEGRE, 3)} × |salon − P1|) g/m³ ; `
      + `sortie si HR salon ≤ ${SEUIL_SORTIE_HR_SALON_PCT} %, salon < ${frNum(thresholds.minSalonTempC)} °C, `
      + `P1 < ${frNum(thresholds.minOutdoorTempC)} °C ou ΔHA < max(${frNum(DELTA_HA_SORTIE_PLANCHER)} ; `
      + `${frNum(DELTA_HA_SORTIE_PAR_DEGRE, 3)} × |salon − P1|) g/m³ ; fenêtre bornée à 4 h, pause 1 h ; `
      + `nuit 22 h–6 h bloquée en hiver, saison inconnue ou air trop froid ; alertes non bloquantes `
      + `HR salon > ${frNum(thresholds.maxSalonRhPct, 0)} % et air entrant ≥ ${frNum(thresholds.maxIncomingRhPct, 0)} % HR ; `
      + `mode 3 seulement envisagé si ΔHA > ${frNum(thresholds.mode3DeltaHa)} g/m³, hypothèse non validée.`
    : `Règle générale mode 2, seuils réglables non fournis à ce rapport : entrée si HR salon ≥ `
      + `${SEUIL_ENTREE_HR_SALON_PCT} %, salon et air entrant P1 au-dessus de leurs seuils réglables d’entrée et `
      + `ΔHA ≥ max(${frNum(DELTA_HA_ENTREE_PLANCHER)} ; ${frNum(DELTA_HA_ENTREE_PAR_DEGRE, 3)} × |salon − P1|) g/m³ ; `
      + `sortie notamment si HR salon ≤ ${SEUIL_SORTIE_HR_SALON_PCT} % ou ΔHA < max(${frNum(DELTA_HA_SORTIE_PLANCHER)} ; `
      + `${frNum(DELTA_HA_SORTIE_PAR_DEGRE, 3)} × |salon − P1|) g/m³ ; fenêtre bornée à 4 h, pause 1 h ; `
      + 'nuit 22 h–6 h bloquée en hiver, saison inconnue ou air trop froid.';

  return [
    '# Rapport VMI3 — VMI Purevent',
    '',
    `Généré le ${dateTime(now)}. Période des relevés : ${range}. `
      + `Dernier relevé : ${lastRecord ? `${dateTime(lastRecord.t)} (${age()})` : 'aucun'}.`,
    '',
    '## En résumé',
    '',
    `${positive} ${period.verdict}`,
    '',
    `${period.medianSalonTemp === null || period.medianSalonRh === null
      ? 'Les médianes du salon sont indisponibles sur cette période. '
      : `Le salon est à ${num(period.medianSalonTemp, '°C')} en médiane de relevés `
        + `et ${num(period.medianSalonRh, '%', 0)} d’humidité relative en médiane de relevés. `}`
      + `La couverture est ${period.coverage} sur ${period.days} jour(s), avec `
      + `${quality.total} relevé(s) et ${quality.usablePairs} paire(s) hygrométrique(s) exploitable(s).`,
    '',
    `Évolution hebdomadaire : ${weeklyStatement}`,
    '',
    '## Hygrométrie de la période',
    '',
    `- ΔHA (salon − air entrant) : médiane pondérée par la durée `
      + `${signed(period.medianDeltaHa, 'g/m³')} ; percentiles pondérés `
      + `p10 ${signed(delta?.p10 ?? null, 'g/m³')}, p25 ${signed(delta?.p25 ?? null, 'g/m³')}, `
      + `p75 ${signed(delta?.p75 ?? null, 'g/m³')}, p90 ${signed(delta?.p90 ?? null, 'g/m³')}.`,
    `- Régimes sur le temps couvert : asséchant ${hours(period.dryingMs)} h `
      + `(${pct(period.dryingShare)}), humidifiant ${hours(period.humidifyingMs)} h `
      + `(${pct(period.humidifyingShare)}), neutre ${hours(period.neutralMs)} h `
      + `(${pct(period.neutralShare)}) ; lacunes non extrapolées ${hours(period.gapMs)} h `
      + `(${pct(period.gapShare)} de la période couverte et des lacunes).`,
    `- HR salon : percentiles pondérés p10 ${num(salonRh?.p10, '%', 0)}, `
      + `p50 ${num(salonRh?.p50, '%', 0)}, p90 ${num(salonRh?.p90, '%', 0)} ; `
      + `au moins 50 % pendant ${pct(salonRh?.shareAbove50)} du temps couvert par la sonde, `
      + `au moins 65 % pendant ${pct(salonRh?.shareAbove65)}.`,
    `- Températures médianes de relevés : salon ${num(period.medianSalonTemp, '°C')}, `
      + `air entrant ${num(period.medianIncomingTemp, '°C')}, point de rosée de l’air entrant `
      + `${num(period.medianDewOut, '°C')}.`,
    `- HR de l’air entrant au moins 95 % pendant ${pct(period.incomingRh?.shareAbove95)} `
      + 'du temps couvert par cette sonde.',
    '',
    '## Selon le moment de la journée',
    '',
    ...(bandLines.length ? bandLines : ['- Tranches horaires indisponibles sur cette période.']),
    '',
    'Ces tranches décrivent la période choisie. Elles ne constituent ni un programme ni une consigne pour aujourd’hui.',
    '',
    '## Modes relevés',
    '',
    ...(modeLines.length ? modeLines : ['- Aucun mode relevé sur cette période.']),
    '',
    'Comparaison descriptive seulement : météo, occupation et chauffes ne sont pas neutralisées entre modes.',
    '',
    '## Dernier état connu dans les relevés',
    '',
    ...(last && lastRecord ? [
      `- Relevé du ${dateTime(lastRecord.t)} (${age()})${lastRecord.reconstructed ? ', date reconstruite approximative' : ''}.`,
      `- Mode brut ${lastRecord.mode ?? '—'} ; débit nominal ${num(lastRecord.airflow, 'm³/h', 0)} `
        + '(nominal ou théorique, pas mesuré).',
      `- Salon : ${num(usableValue(last, 'salonTemp'), '°C')} et `
        + `${num(usableValue(last, 'salonHumidity'), '%', 0)} HR ; air entrant : `
        + `${num(usableValue(last, 'incomingTemp'), '°C')} et `
        + `${num(usableValue(last, 'incomingHumidity'), '%', 0)} HR ; ΔHA `
        + `${signed(last.psychro.deltaHa, 'g/m³')}.`,
      `- Compteur filtre : ${num(lastRecord.filterDays, 'jour(s)', 0)} ; indice filtre brut `
        + `${num(lastRecord.filterIndexPct, '%', 0)}, non interprété comme un encrassement mesuré.`,
      `- Taux de préchauffage relevé : ${num(lastRecord.preheatDutyPct, '%', 0)}.`,
    ] : ['- Aucun relevé disponible.']),
    '',
    '## Qualité des données',
    '',
    `- Relevés : ${quality.total} ; paires hygrométriques exploitables : ${quality.usablePairs}.`,
    `- Placeholders suspects 20 °C/50 % : ${quality.placeholders} ; pics transitoires isolés : `
      + `${quality.spikes} ; valeurs implausibles exclues par champ : ${quality.implausible}.`,
    `- Dates reconstruites : ${reconstructed} relevé(s), heures approximatives.`,
    ...(eventSummary
      ? [`- Codes événement bruts observés, signification non établie : ${eventSummary}.`]
      : []),
    ...(future
      ? ['- Période : couverture bornée à maintenant, le dernier horodatage reconstruit est dans le futur.']
      : []),
    '',
    '## Contexte pour analyse IA — hygro-régulation thermique',
    '',
    'Contexte déclaré par Alexis, non mesuré par ce rapport : le « salon » de Vmi3 est la grande entrée de la maison, où se trouvent la VMI, son assistant à environ 1,50 m de hauteur sur le mur opposé, les bouches de soufflage et le poêle mixte Invicta Aratos. Un autre poêle à bûches, Nestor Martin Harmony 3, chauffe le grand salon voisin. La maison est ancienne, en pierre. Ces éléments servent à interpréter les courbes, mais leur état à chaque heure n’est pas dans les relevés.',
    '',
    '- Sonde salon : assistant VMI dans la grande entrée, à environ 1,50 m, sur le mur opposé à l’Aratos et aux bouches. Elle ne mesure ni le grand salon ni les autres pièces.',
    '- P1 : air entrant avant les résistances de préchauffage. C’est la référence pour l’eau et ΔHA, car chauffer l’air ne retire pas d’eau. P0 : sortie des résistances, donc air effectivement livré au logement ; l’écart salon − P0 décrit le coût thermique de l’air livré. Étiquettes P0/P1 selon documentation publique, non confirmées sur le firmware 6.4.2.',
    '- Préchauffage : dans les données d’Alexis déjà examinées, il est observé inactif ou quasi inactif quand P1 dépasse environ 4 °C ; ne pas en faire une loi générale ni supposer son état hors des relevés fournis.',
    '- Modes : Alexis choisit le mode manuellement ou par programmation. Les paliers internes de vitesse sont distincts du mode et ne sont pas réglés directement par lui. Les débits sont nominaux ou théoriques, pas mesurés.',
    `- ${thresholdLine}`,
    '- Ce que ce rapport ne sait pas : état allumé ou éteint des poêles, combustible bûches ou granulés, puissance et heures exactes de chauffe, vent et infiltrations, occupation et productions d’humidité, températures et humidités des autres pièces, prévisions météo passées, signification des codes événement et de l’indice filtre brut.',
    '',
    'Questions utiles pour une analyse IA, à traiter sans conclusion causale abusive :',
    '1. L’air entrant assèche-t-il le salon sur la période, avec quelle marge et quelle incertitude ?',
    '2. À quelles heures et dans quelles conditions de température et d’HR l’assèchement est-il le plus net ?',
    '3. Quel est le coût thermique approximatif de ventiler plus, en tenant compte de P0, du débit nominal et de l’écart salon − P0 ?',
    '4. Les fenêtres mode 2 relevées coïncident-elles avec des conditions favorables, ou seulement avec des chauffes probables non mesurées ?',
    '5. Quelles limites empêchent de conclure que le mode 2 cause l’évolution observée, et quelles données supplémentaires trancheraient ?',
    '',
    '## Conclusion honnête',
    '',
    `- Ce qui ressort : ${positive}`,
    `- Point d’attention : ${attention.length ? attention.join(' ; ') : 'aucun point majeur ne ressort des seuls chiffres ci-dessus'}.`,
    '- Limite : ce rapport décrit l’air apporté et les relevés de la période choisie. '
      + 'Il ne dit pas à lui seul l’état d’humidité de toute la maison, car chauffes, occupation, murs et autres pièces comptent aussi. '
      + 'Il ne contient ni programme du jour ni verdict sur mesures fraîches.',
    '',
    '## Méthode et limites',
    '',
    '- ΔHA positif : air entrant plus sec en humidité absolue que le salon ; ΔHA négatif : air entrant plus humide.',
    '- Médianes et percentiles dits pondérés : pondérés par la durée couverte, interpolation bornée à 2 h, trous jamais extrapolés.',
    '- Seuil ΔHA ±1 g/m³ : heuristique de l’ordre de l’incertitude des sondes, verdicts en « potentiel », jamais causaux.',
    '- Psychrométrie de Magnus ; coefficients sur glace sous 0 °C (point de gelée).',
    '- Sondes P0/P1 documentées selon documentation publique EnOcean '
      + '(sortie résistances, entrée d’air), non confirmé sur firmware '
      + '6.4.2 ; salon assistant supposé.',
    '- Débits : nominaux ou théoriques, pas mesurés. Indice filtre et codes événement : valeurs brutes non interprétées.',
    '',
  ].join('\n');
}
