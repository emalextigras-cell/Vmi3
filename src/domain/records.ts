/**
 * Relevés normalisés VmiRecord : interprétation des 122 colonnes de
 * l'historique VMI, partagée entre le flux BLE et l'import de fichiers.
 *
 * Mapping repris de Vmi2 (dataio.js) après audit :
 * - indices de secours vérifiés sur l'export réel d'Alexis (13/12/2026) ;
 * - P0 (40-42) = sortie résistances supposée, P1 (43-45) = entrée d'air
 *   supposée, salon = assistant ASSIS Data1/Data2 (117/118) : étiquettes
 *   supposées, affichées comme telles dans l'UI ;
 * - sentinelles OFF/NA/vide -> null, jamais 0 ;
 * - correction d'horloge prudente : les lignes datées avant 2020 (horloge
 *   VMI fausse, constaté 2018) sont reconstruites depuis le compteur de
 *   jours de fonctionnement, ancré par vote majoritaire sur les repères
 *   plausibles (voir reconstructClock), marquées `reconstructed`, date
 *   brute conservée.
 */

export interface VmiRecord {
  /** Horodatage retenu (ms), reconstruit si `reconstructed`. */
  t: number;
  /** Date brute JJ/MM/AAAA hh:mm:ss telle que reçue. */
  rawDate: string;
  reconstructed: boolean;
  /** Heure civile répétée au changement d'heure : première occurrence
   * retenue, incertitude conservée au lieu d'être masquée. */
  ambiguousLocalTime?: boolean;
  event: number | null;
  /** Code mode brut — ce n'est PAS la vitesse manuelle (audit Vmi2). */
  mode: number | null;
  /** Colonnes consignes/état brutes : sémantique non documentée, jamais interprétées. */
  consRes: number | null;
  consHydroR: number | null;
  consTmax: number | null;
  seasonCode: number | null;
  systemStateCode: number | null;
  failureCode: number | null;
  speedCode: number | null;
  airflow: number | null;
  rpm: number | null;
  pwm: number | null;
  volume: number | null;
  durationDays: number | null;
  filterIndexPct: number | null;
  /** Compteur filtre en jours (colonne Etat filtre) : établi par corrélation
   * 14/12/2026, écart quasi constant ~14 j avec la durée de fonctionnement. */
  filterDays: number | null;
  /** Cons Dp brut : fonction déterministe du débit chez Alexis, consigne
   * de pression supposée, unité non établie — jamais interprété. */
  consDp: number | null;
  /** % fonct du groupe Résistance : taux préchauffage établi par corrélation
   * (nul >~4,2 °C ext., corrélation -0,95 avec Tempext quand actif). */
  preheatDutyPct: number | null;
  /** Position volet bypass réelle, brute : surveillée en changement. */
  bypassPosition: number | null;
  /** TRMN brut (°C) : variation lente corrélée à l'extérieur, moyenne
   * longue supposée, formule non établie — affiché comme supposé. */
  trmnC: number | null;
  /** Hum abs constructeur P0/P1 : ~0,8× Magnus (corrélation >0,999),
   * convention non établie — conservées/exportées, jamais utilisées. */
  probeManufacturerHa: number | null;
  incomingManufacturerHa: number | null;
  /** att assistant : 255 = absence établie (45/45 placeholders salon
   * le 14/12/2026) ; autres valeurs = atténuation supposée, brute. */
  assistantAttenuation: number | null;
  assistantAbsent: boolean;
  /** Version Soft historique, constante sur l'installation. */
  softwareVersion: string | null;
  motorPressure: number | null;
  outdoorTemp: number | null;
  /** P0, sortie résistances supposée. */
  probeTemp: number | null;
  probeHumidity: number | null;
  /** P1, entrée d'air supposée. */
  incomingTemp: number | null;
  incomingHumidity: number | null;
  /** Assistant salon supposé (ASSIS Data1/Data2). */
  salonTemp: number | null;
  salonHumidity: number | null;
  source: 'ble' | 'import';
}

export const FALLBACK_COLUMN = {
  date: 0, event: 1, volume: 2, mode: 3, consRes: 4, consHydroR: 5,
  consTmax: 7, durationDays: 11, season: 12, systemState: 13, failure: 14,
  motorPressure: 19, filterDays: 20, filterIndexPct: 21, speed: 22, airflow: 23,
  consDp: 24, rpm: 25, pwm: 26, preheatDutyPct: 28, bypassPosition: 34, trmnC: 8, softwareVersion: 10, outdoorTemp: 39, probeTemp: 40, probeHumidity: 41, probeManufacturerHa: 42, incomingManufacturerHa: 45, assistantAttenuation: 120,
  incomingTemp: 43, incomingHumidity: 44, salonTemp: 117, salonHumidity: 118,
} as const;

export type ColumnMapping = Record<keyof typeof FALLBACK_COLUMN, number>;

const HEADER_ALIASES: Partial<Record<keyof typeof FALLBACK_COLUMN, string[]>> = {
  date: ['date'], event: ['event', 'evenement'], volume: ['vol m3', 'volume m3'],
  mode: ['mode'], consRes: ['cons res'], consHydroR: ['cons hydror'],
  consTmax: ['cons tmax'], motorPressure: ['pression moteur'],
  durationDays: ['duree fonc j', 'duree fonctionnement j'], season: ['saison'],
  systemState: ['etat systeme'], failure: ['panne'],
  filterIndexPct: ['indice encr %', 'indice encrassement %'],
  filterDays: ['etat filtre'], consDp: ['cons dp'],
  preheatDutyPct: ['% fonct'], bypassPosition: ['position volet reel'], trmnC: ['trmn deg'], softwareVersion: ['version soft'],
  speed: ['vitesse'], airflow: ['debit'], rpm: ['tachy rpm'],
  pwm: ['pwm 1 1000', 'pwm'], outdoorTemp: ['tempext', 'temperature exterieure'],
};

/**
 * Alias des exports analytiques (ancien format Vmi2 constaté le
 * 14/12/2026 chez Alexis : date_heure, salon_HR_pct, sonde1_*,
 * air_entrant_*, regime_tr_min, filtre_jours_usage ; et export
 * analytique Vmi3 actuel : salon_hum_rel_pct, entrant_*, sonde_p0_*,
 * debit_m3_h…). Les colonnes calculées (HA, rosée, delta) ne sont pas
 * mappées : elles sont recalculées depuis température/humidité.
 * sonde1 = P0 sortie résistances (t1 de Vmi2), filtre_jours_usage et
 * etat_filtre_brut = compteur filtre en jours (colonne Etat filtre).
 */
const ANALYTIC_ALIASES: Partial<Record<keyof typeof FALLBACK_COLUMN, string[]>> = {
  date: ['date heure'],
  salonTemp: ['salon temp c'],
  salonHumidity: ['salon hr pct', 'salon hum rel pct'],
  probeTemp: ['sonde1 temp c', 'sonde p0 temp c'],
  probeHumidity: ['sonde1 hr pct', 'sonde p0 hum rel pct'],
  incomingTemp: ['air entrant temp c', 'entrant temp c'],
  incomingHumidity: ['air entrant hr pct', 'entrant hum rel pct'],
  outdoorTemp: ['temperature exterieure vmi plus c', 'exterieur temp c'],
  rpm: ['regime tr min', 'tachy rpm'],
  filterDays: ['filtre jours usage', 'filtre compteur jours', 'etat filtre brut'],
  durationDays: ['jours fonctionnement', 'duree fonctionnement j'],
  filterIndexPct: ['indice encrassement pct'],
  airflow: ['debit m3 h', 'debit vmi plus brut'],
  speed: ['vitesse code', 'vitesse vmi plus code brut'],
  pwm: ['pwm', 'pwm vmi plus brut'],
  mode: ['mode brut', 'mode vmi plus brut'],
  volume: ['volume vmi plus m3 brut'],
  consDp: ['cons dp brut', 'cons dp vmi plus brut'],
  motorPressure: ['pression moteur'],
  preheatDutyPct: ['prechauffage taux pct'],
  event: ['evenement'],
  season: ['saison code brut'],
  trmnC: ['trmn c brut moyenne longue supposee'],
  probeManufacturerHa: ['vmi plus p0 hum abs brute', 'sonde p0 hum abs constructeur non utilisee'],
  incomingManufacturerHa: ['vmi plus p1 hum abs brute', 'entrant hum abs constructeur non utilisee'],
  assistantAttenuation: ['assistant attenuation brute supposee'],
  softwareVersion: ['version logicielle vmi'],
};

export function normalizeHeader(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();
}

/** En-tête VMI+ cherché dans les 20 premières lignes, exige Date+Mode+Debit. */
export function findHeaderRowIndex(rows: readonly (readonly unknown[])[], maxRows = 20): number {
  const limit = Math.min(rows.length, Math.max(1, maxRows));
  for (let i = 0; i < limit; i++) {
    const headers = (rows[i] ?? []).map(normalizeHeader);
    if (headers.includes('date') && headers.includes('mode') && headers.includes('debit')) return i;
  }
  return -1;
}

export function columnMapping(
  headerRow: readonly unknown[] | null,
  groupRow: readonly unknown[] | null,
): ColumnMapping {
  const mapping: ColumnMapping = { ...FALLBACK_COLUMN };
  const groups = (groupRow ?? []).map(normalizeHeader);
  const p0 = groups.indexOf('p0 sortieresitance');
  const p1 = groups.indexOf('p1 entreeair');
  const asst = groups.indexOf('asst');
  if (p0 >= 0) { mapping.probeTemp = p0; mapping.probeHumidity = p0 + 1; mapping.probeManufacturerHa = p0 + 2; }
  if (p1 >= 0) { mapping.incomingTemp = p1; mapping.incomingHumidity = p1 + 1; mapping.incomingManufacturerHa = p1 + 2; }
  if (asst >= 0) { mapping.salonTemp = asst + 2; mapping.salonHumidity = asst + 3; mapping.assistantAttenuation = asst + 5; }
  const headers = (headerRow ?? []).map(normalizeHeader);
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const index = headers.findIndex((h) => (aliases ?? []).includes(h));
    if (index >= 0) mapping[key as keyof ColumnMapping] = index;
  }
  return mapping;
}

/**
 * En-tête d'export analytique cherché dans les 20 premières lignes :
 * exige date_heure + salon_temp_C + une température d'air entrant.
 * Sans cela, l'ancien import retombait sur les indices VMI+ de
 * secours (salon en colonne 117…) et rejetait toutes les lignes
 * faute de mesure — refus constaté le 14/12/2026.
 */
export function findAnalyticHeaderRowIndex(
  rows: readonly (readonly unknown[])[], maxRows = 20,
): number {
  const limit = Math.min(rows.length, Math.max(1, maxRows));
  for (let i = 0; i < limit; i++) {
    const headers = (rows[i] ?? []).map(normalizeHeader);
    if (headers.includes('date heure') && headers.includes('salon temp c')
      && (headers.includes('air entrant temp c') || headers.includes('entrant temp c'))) {
      return i;
    }
  }
  return -1;
}

/**
 * Mapping analytique : tout champ absent vaut -1 (null à la lecture),
 * jamais un indice de secours VMI+ qui lirait une autre colonne.
 */
export function analyticColumnMapping(headerRow: readonly unknown[]): ColumnMapping {
  const mapping = Object.fromEntries(
    Object.keys(FALLBACK_COLUMN).map((key) => [key, -1]),
  ) as ColumnMapping;
  const headers = headerRow.map(normalizeHeader);
  for (const [key, aliases] of Object.entries(ANALYTIC_ALIASES)) {
    const index = headers.findIndex((h) => (aliases ?? []).includes(h));
    if (index >= 0) mapping[key as keyof ColumnMapping] = index;
  }
  return mapping;
}

/** Colonnes de provenance des exports analytiques, hors mapping numérique. */
export interface AnalyticProvenanceColumns {
  rawDate: number;
  reconstructed: number;
  assistantAbsent: number;
}

export function analyticProvenanceColumns(
  headerRow: readonly unknown[],
): AnalyticProvenanceColumns {
  const headers = headerRow.map(normalizeHeader);
  return {
    rawDate: headers.indexOf('date brute vmi plus'),
    reconstructed: headers.indexOf('date reconstruite'),
    assistantAbsent: headers.indexOf('assistant absent att255'),
  };
}

const SENTINELS = new Set(['', 'off', 'na', 'n/a', 'fu', 'text', 'inactif', '-']);

/** Nombre strict : virgule décimale acceptée, sentinelles -> null. */
export function parseNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value ?? '').trim();
  if (SENTINELS.has(text.toLowerCase())) return null;
  if (!/^[+-]?(\d+([.,]\d*)?|[.,]\d+)([eE][+-]?\d+)?$/.test(text)) return null;
  const parsed = Number(text.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

/** Candidats d'instant pour une heure civile locale (0 = inexistante DST,
 * 2 = répétée). Porté de Vmi2. */
export function localDateTimeCandidates(
  year: number, month: number, day: number, hour: number, minute: number, second: number,
): number[] {
  if (![year, month, day, hour, minute, second].every(Number.isInteger)
    || month < 1 || month > 12 || day < 1 || day > 31
    || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return [];
  const wall = new Date(0);
  wall.setUTCFullYear(year, month - 1, day);
  wall.setUTCHours(hour, minute, second, 0);
  const wallUtc = wall.getTime();
  if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1
    || wall.getUTCDate() !== day) return [];
  const candidates = new Set<number>();
  for (const offsetGuess of [-14, -2, 0, 2, 14]) {
    const probe = new Date(wallUtc + offsetGuess * 3_600_000);
    const offset = -probe.getTimezoneOffset() * 60_000;
    const candidate = wallUtc - offset;
    const check = new Date(candidate);
    if (check.getFullYear() === year && check.getMonth() === month - 1
      && check.getDate() === day && check.getHours() === hour
      && check.getMinutes() === minute && check.getSeconds() === second) {
      candidates.add(candidate);
    }
  }
  return [...candidates].sort((a, b) => a - b);
}

export interface ParsedDate {
  t: number;
  /** Heure civile répétée (DST automne) : instant ambigu. */
  ambiguous: boolean;
}

/**
 * Date texte VMI : toujours jour d'abord (JJ/MM/AAAA), quelle que soit
 * la source (BLE, CSV, XLSX). L'ancien mode « mois d'abord » pour les
 * tableurs (hypothèse Vmi2) lisait le 5 décembre comme un 12 mai et
 * rejetait le 13 décembre : il a été supprimé, pas seulement désactivé,
 * pour que le bug ne puisse pas revenir par un paramètre. Les cellules
 * date XLSX arrivent ici déjà converties depuis leur sériel Excel
 * (voir import.ts), indépendamment du format d'affichage FR/US.
 */
export function parseVmiDate(value: unknown): ParsedDate | null {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!match) {
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!iso) return null;
    const candidates = localDateTimeCandidates(
      Number(iso[1]), Number(iso[2]), Number(iso[3]),
      Number(iso[4]), Number(iso[5]), Number(iso[6] ?? 0));
    return candidates.length ? { t: candidates[0]!, ambiguous: candidates.length > 1 } : null;
  }
  const day = Number(match[1]);
  const month = Number(match[2]);
  const candidates = localDateTimeCandidates(
    Number(match[3]), month, day,
    Number(match[4] ?? 0), Number(match[5] ?? 0), Number(match[6] ?? 0));
  return candidates.length ? { t: candidates[0]!, ambiguous: candidates.length > 1 } : null;
}

export function recordFromCells(
  cells: readonly unknown[],
  mapping: ColumnMapping,
  source: 'ble' | 'import',
): VmiRecord | null {
  const rawDate = String(cells[mapping.date] ?? '').trim();
  const parsed = parseVmiDate(cells[mapping.date]);
  if (!parsed) return null;
  const num = (key: keyof ColumnMapping): number | null => parseNumber(cells[mapping[key]]);
  const att = num('assistantAttenuation');
  const software = String(cells[mapping.softwareVersion] ?? '').trim();
  const record: VmiRecord = {
    t: parsed.t, rawDate, reconstructed: false,
    ...(parsed.ambiguous ? { ambiguousLocalTime: true } : {}),
    event: num('event'), mode: num('mode'),
    consRes: num('consRes'), consHydroR: num('consHydroR'), consTmax: num('consTmax'),
    seasonCode: num('season'), systemStateCode: num('systemState'), failureCode: num('failure'),
    speedCode: num('speed'),
    airflow: num('airflow'), rpm: num('rpm'), pwm: num('pwm'),
    volume: num('volume'), durationDays: num('durationDays'),
    filterIndexPct: num('filterIndexPct'), filterDays: num('filterDays'),
    consDp: num('consDp'), preheatDutyPct: num('preheatDutyPct'),
    bypassPosition: num('bypassPosition'), trmnC: num('trmnC'),
    probeManufacturerHa: num('probeManufacturerHa'),
    incomingManufacturerHa: num('incomingManufacturerHa'),
    assistantAttenuation: att === 255 ? null : att,
    assistantAbsent: att === 255,
    softwareVersion: software && !SENTINELS.has(software.toLowerCase()) ? software : null,
    motorPressure: num('motorPressure'),
    outdoorTemp: num('outdoorTemp'),
    probeTemp: num('probeTemp'), probeHumidity: num('probeHumidity'),
    incomingTemp: num('incomingTemp'), incomingHumidity: num('incomingHumidity'),
    salonTemp: num('salonTemp'), salonHumidity: num('salonHumidity'),
    source,
  };
  const hasMeasure = [record.airflow, record.rpm, record.salonTemp, record.incomingTemp,
    record.probeTemp, record.outdoorTemp].some((v) => v !== null);
  return hasMeasure ? record : null;
}

export function recordFromLine(line: string, source: 'ble' | 'import' = 'ble'): VmiRecord | null {
  return recordFromCells(line.split(';'), { ...FALLBACK_COLUMN }, source);
}

const PLAUSIBLE_MIN = Date.UTC(2020, 0, 1);

/**
 * Écart maximal, en jours de compteur, entre un relevé d'horloge fausse
 * et l'ancre plausible, dans les deux sens. Au-delà, la reconstruction
 * serait une extrapolation sauvage (compteur aberrant, longue absence
 * sans relevé plausible) : la date brute est gardée et le relevé exclu,
 * mais compté et affiché (voir falseClockExcluded).
 */
export const RECONSTRUCT_MAX_DAY_OFFSET = 62;

const DAY_MS = 86_400_000;

/** Numéro de jour civil local, pour comparer dates et compteur en jours. */
function dayNumber(t: number): number {
  const d = new Date(t);
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

interface ModeResult { value: number; count: number }

/**
 * Mode strict : null si ex æquo en tête. Un vote partagé ne doit pas
 * trancher une reconstruction de dates.
 */
function strictMode(values: readonly number[]): ModeResult | null {
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: ModeResult | null = null;
  let tied = false;
  for (const [value, count] of counts) {
    if (!best || count > best.count) { best = { value, count }; tied = false; }
    else if (count === best.count) tied = true;
  }
  return tied ? null : best;
}

/**
 * Reconstruction prudente des dates d'horloge fausse (< 2020) via le
 * compteur de jours de fonctionnement.
 *
 * Ancrage robuste adapté de Vmi2 (clock-correction.js), sans copie
 * aveugle : Vmi2 distinguait flux entrant et historique et rejetait les
 * relevés futurs ; Vmi3 reconstruit l'ensemble fusionné et conserve
 * toutes les lignes. Adaptations retenues :
 * - repères plausibles (>= 2020) porteurs du compteur, de préférence à
 *   partir de 10 h (transitions quotidiennes du compteur observées
 *   entre ~2 h et 8 h 35 chez Alexis ; le seuil évite de mélanger deux
 *   journées de compteur). Repli sur tous les repères si moins de deux
 *   repères >= 10 h, pour ne pas perdre les cas épars ;
 * - décalage d'époque (jour civil - compteur) par mode strict des
 *   repères, avec concordance majoritaire exigée dès deux repères :
 *   une ancre aberrante unique, même la plus récente, est neutralisée
 *   par le vote au lieu de gouverner seule comme avant ;
 * - discontinuité soutenue du compteur (recul ou saut impossible au vu
 *   du temps écoulé, confirmée par au moins deux journées de repères
 *   concordantes) : seuls les repères du nouveau régime ancrent, jamais
 *   l'ancien décalage. Une discontinuité isolée non confirmée ne suffit
 *   pas à écarter le vote global ;
 * - dates fausses regroupées en épisodes (trous > 3 jours) : décalage
 *   propre à chaque épisode par mode, heure brute conservée.
 *
 * Acquis Vmi3 conservés : borne ±62 jours de compteur autour des
 * repères concordants, date reconstruite <= maintenant + 2 jours,
 * écart négatif autorisé dans la borne (relevés du 14/12/2026 datés
 * juin 2018, compteur 220 contre repères à 219). Sans ancrage fiable,
 * la date brute est gardée, le relevé inéligible mais compté et
 * affiché (voir falseClockExcluded) : aucune ligne n'est perdue.
 */
export function reconstructClock(records: VmiRecord[], now = Date.now()): VmiRecord[] {
  const plausible = records
    .filter((r) => r.t >= PLAUSIBLE_MIN && r.t <= now + 2 * DAY_MS && r.durationDays !== null)
    .sort((a, b) => a.t - b.t);
  if (!plausible.length) return records;
  const afterTen = plausible.filter((r) => new Date(r.t).getHours() >= 10);
  const references = afterTen.length >= 2 ? afterTen : plausible;
  const epochOf = (r: VmiRecord): number => dayNumber(r.t) - (r.durationDays ?? 0);

  // Segments séparés par une discontinuité du compteur : recul d'au
  // moins 2 jours, ou hausse impossible au vu du temps écoulé (+2 j de
  // tolérance pour les frontières de journée).
  const segments: VmiRecord[][] = [[references[0]!]];
  for (const record of references.slice(1)) {
    const previous = segments[segments.length - 1]!.at(-1)!;
    const increase = (record.durationDays ?? 0) - (previous.durationDays ?? 0);
    const elapsedDays = Math.max(0, (record.t - previous.t) / DAY_MS);
    if (increase < -1 || increase > Math.ceil(elapsedDays) + 2) segments.push([record]);
    else segments[segments.length - 1]!.push(record);
  }
  // Dernier segment soutenu : >= 2 journées distinctes et mode strict
  // majoritaire. S'il porte un autre décalage que tout ce qui précède,
  // c'est un nouveau régime de compteur (remise à zéro ou saut) : lui
  // seul ancre. Sinon, vote global sur tous les repères.
  let anchorPool = references;
  if (segments.length > 1) {
    for (let i = segments.length - 1; i >= 1; i--) {
      const segment = segments[i]!;
      const distinctDays = new Set(segment.map((r) => `${dayNumber(r.t)}|${r.durationDays}`));
      const segmentMode = strictMode(segment.map(epochOf));
      if (distinctDays.size < 2 || !segmentMode
        || segmentMode.count <= segment.length / 2) continue;
      const beforeMode = strictMode(references.slice(0, references.indexOf(segment[0]!)).map(epochOf));
      if (!beforeMode || beforeMode.value !== segmentMode.value) anchorPool = segment;
      break;
    }
  }
  const epochMode = strictMode(anchorPool.map(epochOf));
  if (!epochMode) return records;
  // Concordance faible : pas de reconstruction sauvage. Un repère unique
  // reste accepté (cas épars, comportement historique), deux repères
  // doivent s'accorder, au-delà le mode doit être majoritaire.
  if (anchorPool.length >= 2 && epochMode.count <= anchorPool.length / 2) return records;
  const epochOffset = epochMode.value;
  const concordant = anchorPool.filter((r) => epochOf(r) === epochOffset);
  const minDuration = Math.min(...concordant.map((r) => r.durationDays ?? 0));
  const maxDuration = Math.max(...concordant.map((r) => r.durationDays ?? 0));

  const bad = records
    .filter((r) => r.t < PLAUSIBLE_MIN && r.durationDays !== null)
    .sort((a, b) => a.t - b.t);
  if (!bad.length) return records;
  const episodes: VmiRecord[][] = [];
  for (const record of bad) {
    const current = episodes[episodes.length - 1];
    if (!current || record.t - current[current.length - 1]!.t > 3 * DAY_MS) {
      episodes.push([record]);
    } else current.push(record);
  }

  const rebuiltByRecord = new Map<VmiRecord, number>();
  for (const episode of episodes) {
    const episodeAfterTen = episode.filter((r) => new Date(r.t).getHours() >= 10);
    const voters = episodeAfterTen.length >= 2 ? episodeAfterTen : episode;
    const offsetMode = strictMode(
      voters.map((r) => epochOffset + (r.durationDays ?? 0) - dayNumber(r.t)));
    if (!offsetMode) continue;
    if (voters.length >= 2 && offsetMode.count <= voters.length / 2) continue;
    // Le décalage peut changer durablement au milieu d'un épisode
    // (audit ChatGPT 17/12 : 66 lignes sur 338 décalées d'un jour par
    // le seul vote majoritaire). Un groupe contigu d'au moins trois
    // lignes portant le même autre décalage garde le sien ; les
    // écarts isolés restent neutralisés par le vote de l'épisode.
    const ownOffset = episode.map(
      (r) => epochOffset + (r.durationDays ?? 0) - dayNumber(r.t));
    const appliedOffset = episode.map((_, i) => {
      const value = ownOffset[i]!;
      let start = i; let end = i;
      while (start > 0 && ownOffset[start - 1] === value) start--;
      while (end + 1 < ownOffset.length && ownOffset[end + 1] === value) end++;
      return end - start + 1 >= 3 ? value : offsetMode.value;
    });
    for (const [index, record] of episode.entries()) {
      const duration = record.durationDays ?? 0;
      if (duration < minDuration - RECONSTRUCT_MAX_DAY_OFFSET
        || duration > maxDuration + RECONSTRUCT_MAX_DAY_OFFSET) continue;
      const raw = new Date(record.t);
      const rebuilt = new Date(
        raw.getFullYear(), raw.getMonth(), raw.getDate() + appliedOffset[index]!,
        raw.getHours(), raw.getMinutes(), raw.getSeconds());
      if (rebuilt.getTime() > now + 2 * DAY_MS) continue;
      rebuiltByRecord.set(record, rebuilt.getTime());
    }
  }
  if (!rebuiltByRecord.size) return records;
  return records.map((r) => {
    const t = rebuiltByRecord.get(r);
    return t === undefined ? r : { ...r, t, reconstructed: true };
  });
}

export interface FalseClockExcluded {
  count: number;
  /** Date brute du relevé exclu le plus récent, telle que reçue. */
  lastRawDate: string | null;
  /** Relevés datés dans le futur au-delà de la tolérance, exclus des écrans. */
  futureCount: number;
  /**
   * Avance minimale de l'horloge qui les a datés, en minutes : le relevé
   * futur le plus récent a été produit au plus tard maintenant, donc son
   * horodatage dépasse l'heure réelle d'au moins cet écart. Borne basse
   * vérifiable, pas une estimation du décalage complet.
   */
  futureAdvanceMinutes: number | null;
}

/**
 * Relevés exclus des écrans parce que leur date d'horloge fausse (< 2020)
 * n'a pas pu être reconstruite, ou parce qu'ils sont datés dans le futur.
 * Comptés pour que le masquage ne soit jamais silencieux : les lignes
 * restent conservées en local.
 *
 * Cas du 14/12/2026 : la reconstruction replace le jour via le compteur
 * mais conserve l'heure brute de l'horloge fausse, décalée d'environ
 * 1 h 30 (relevé « 12:59 » reçu à 11:25). Afficher cette heure future
 * comme une mesure présente serait faux ; corriger par un décalage
 * estimé depuis l'excès serait instable (l'excès fond avec le temps,
 * les horodatages bougeraient à chaque ouverture). Le choix honnête :
 * exclure temporairement les relevés futurs, les compter et dire
 * l'avance minimale constatée ; ils deviennent visibles quand l'heure
 * réelle rattrape leur horodatage, leur heure restant approximative.
 */
export function falseClockExcluded(
  records: readonly VmiRecord[], now = Date.now(),
): FalseClockExcluded {
  const excluded = records.filter((r) => r.t < PLAUSIBLE_MIN);
  const future = records.filter((r) => r.t > now + FUTURE_TOLERANCE_MS);
  const last = excluded.length
    ? excluded.reduce((a, b) => (b.t > a.t ? b : a)) : null;
  const newestFuture = future.length
    ? future.reduce((a, b) => (b.t > a.t ? b : a)) : null;
  return {
    count: excluded.length,
    lastRawDate: last?.rawDate ?? null,
    futureCount: future.length,
    futureAdvanceMinutes: newestFuture
      ? Math.round((newestFuture.t - now) / 60_000) : null,
  };
}

/** Éligible aux analyses : date plausible, pas dans le futur lointain. */
const NUMERIC_RECORD_FIELDS = [
  'event', 'mode', 'consRes', 'consHydroR', 'consTmax', 'seasonCode',
  'systemStateCode', 'failureCode', 'speedCode', 'airflow', 'rpm', 'pwm', 'volume',
  'durationDays', 'filterIndexPct', 'filterDays', 'consDp', 'preheatDutyPct',
  'bypassPosition', 'trmnC', 'probeManufacturerHa', 'incomingManufacturerHa',
  'assistantAttenuation', 'motorPressure', 'outdoorTemp',
  'probeTemp', 'probeHumidity', 'incomingTemp', 'incomingHumidity',
  'salonTemp', 'salonHumidity',
] as const;

/**
 * Validation d'un relevé restauré/chargé : forme complète exigée, sinon
 * l'aval (rapports, analyses) peut planter sur un champ absent. Les
 * champs numériques absents d'une ancienne sauvegarde sont normalisés
 * en null plutôt que de faire perdre tout le relevé.
 */
export function isValidRecord(value: unknown): value is VmiRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  if (typeof r.t !== 'number' || !Number.isFinite(r.t)) return false;
  if (typeof r.rawDate !== 'string') return false;
  if (r.source !== 'ble' && r.source !== 'import') return false;
  for (const field of NUMERIC_RECORD_FIELDS) {
    const v = r[field];
    if (v === undefined) { r[field] = null; continue; }
    if (v !== null && (typeof v !== 'number' || !Number.isFinite(v))) return false;
  }
  if (r.reconstructed === undefined) r.reconstructed = false;
  if (typeof r.reconstructed !== 'boolean') return false;
  if (r.ambiguousLocalTime !== undefined
    && typeof r.ambiguousLocalTime !== 'boolean') return false;
  if (r.assistantAbsent === undefined) r.assistantAbsent = false;
  if (typeof r.assistantAbsent !== 'boolean') return false;
  if (r.softwareVersion === undefined) r.softwareVersion = null;
  if (r.softwareVersion !== null && typeof r.softwareVersion !== 'string') return false;
  return true;
}

/**
 * Tolérance d'avance d'horloge pour l'éligibilité : un relevé daté plus
 * de 15 minutes dans le futur n'est pas affiché comme mesure présente
 * (voir falseClockExcluded pour le comptage visible). L'ancienne borne
 * de +2 jours laissait passer l'heure reconstruite décalée de ~1 h 30
 * constatée le 14/12/2026.
 */
export const FUTURE_TOLERANCE_MS = 15 * 60_000;

export function isEligible(record: VmiRecord, now = Date.now()): boolean {
  return record.t >= PLAUSIBLE_MIN && record.t <= now + FUTURE_TOLERANCE_MS;
}

/**
 * Clé d'identité d'un relevé pour la déduplication exacte : horodatage
 * + toutes les valeurs numériques. `rawDate`, `reconstructed` et
 * `source` sont exclus à dessein : le même relevé importé en CSV puis
 * en XLSX, ou restauré depuis une sauvegarde, est le même relevé.
 * Deux relevés de même horodatage mais de valeurs différentes ont des
 * clés différentes : ils sont conservés tous les deux et c'est
 * `mergeRecords` qui tranche (fusion complémentaire ou exclusion du
 * groupe contradictoire), jamais la déduplication.
 */
export function recordKey(record: VmiRecord): string {
  return JSON.stringify([record.t, ...NUMERIC_RECORD_FIELDS.map((f) => record[f])]);
}

export interface DedupeResult {
  records: VmiRecord[];
  /** Doublons exacts écartés (premier exemplaire conservé, ordre gardé). */
  duplicates: number;
}

/** Écarte les doublons exacts (double import, double restauration). */
export function dedupeRecords(records: readonly VmiRecord[]): DedupeResult {
  const seen = new Set<string>();
  const kept: VmiRecord[] = [];
  let duplicates = 0;
  for (const record of records) {
    const key = recordKey(record);
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    kept.push(record);
  }
  return { records: kept, duplicates };
}

export interface MergeResult {
  records: VmiRecord[];
  /** Groupes de même horodatage aux valeurs contradictoires, exclus. */
  conflicts: number;
  duplicates: number;
}

const COMPARE_FIELDS: (keyof VmiRecord)[] = [
  'mode', 'airflow', 'rpm', 'salonTemp', 'salonHumidity',
  'incomingTemp', 'incomingHumidity', 'probeTemp', 'probeHumidity',
];

/**
 * Fusion par horodatage : doublons identiques fusionnés champ à champ,
 * groupes contradictoires exclus en bloc (jamais de choix arbitraire).
 */
export function mergeRecords(all: VmiRecord[]): MergeResult {
  const byTime = new Map<number, VmiRecord[]>();
  for (const record of all) {
    const group = byTime.get(record.t) ?? [];
    group.push(record);
    byTime.set(record.t, group);
  }
  const records: VmiRecord[] = [];
  let conflicts = 0;
  let duplicates = 0;
  for (const group of byTime.values()) {
    if (group.length === 1) { records.push(group[0]!); continue; }
    const contradictory = COMPARE_FIELDS.some((field) => {
      const values = new Set(group.map((r) => r[field]).filter((v) => v !== null));
      return values.size > 1;
    });
    if (contradictory) { conflicts++; continue; }
    duplicates += group.length - 1;
    const merged = { ...group[0]! };
    for (const record of group.slice(1)) {
      for (const key of Object.keys(merged) as (keyof VmiRecord)[]) {
        if (merged[key] === null && record[key] !== null) {
          (merged as Record<string, unknown>)[key] = record[key];
        }
      }
      merged.reconstructed = merged.reconstructed && record.reconstructed;
    }
    records.push(merged);
  }
  records.sort((a, b) => a.t - b.t);
  return { records, conflicts, duplicates };
}
