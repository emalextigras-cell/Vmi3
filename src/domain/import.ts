/**
 * Import de fichiers VMI+ (CSV, XLSX) — repris de Vmi2 après audit :
 * archivage SHA-256 avant parsing, limites anti zip-bomb (XLSX seulement,
 * correction du blocage .xls de Vmi2), compteurs détaillés, doublons
 * exacts écartés (contradictoires exclus à la fusion), SheetJS 0.20.3
 * vendorisé chargé paresseusement avec SRI (pas le paquet npm figé en
 * 0.18.5). Dates : texte toujours JJ/MM/AAAA ; cellules date XLSX lues
 * en sériel Excel, indépendantes du format d'affichage FR/US.
 */
import {
  analyticColumnMapping, analyticProvenanceColumns, columnMapping, dedupeRecords,
  findAnalyticHeaderRowIndex, findHeaderRowIndex, recordFromCells, type VmiRecord,
} from './records';

export interface ImportReport {
  fileName: string;
  kind: 'csv' | 'xlsx';
  totalRows: number;
  imported: number;
  invalid: number;
  ambiguousDates: number;
  headerFound: boolean;
  warnings: string[];
  records: VmiRecord[];
}

export const IMPORT_LIMITS = {
  csvBytes: 5 * 1024 * 1024,
  xlsxBytes: 10 * 1024 * 1024,
  zipEntries: 10_000,
  zipUncompressedBytes: 50 * 1024 * 1024,
  maxRows: 100_000,
} as const;

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Budget d'archive XLSX : répertoire central ZIP inspecté avant SheetJS. */
export function assertXlsxBudget(buffer: ArrayBuffer): void {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  // End of central directory : signature 0x06054b50, cherchée en fin de fichier.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Fichier XLSX illisible : répertoire ZIP introuvable.');
  const entries = view.getUint16(eocd + 10, true);
  if (entries > IMPORT_LIMITS.zipEntries) {
    throw new Error(`XLSX refusé : ${entries} entrées ZIP (limite ${IMPORT_LIMITS.zipEntries}).`);
  }
  let offset = view.getUint32(eocd + 16, true);
  let uncompressed = 0;
  for (let i = 0; i < entries; i++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    uncompressed += view.getUint32(offset + 24, true);
    if (uncompressed > IMPORT_LIMITS.zipUncompressedBytes) {
      throw new Error('XLSX refusé : taille décompressée excessive (protection anti zip-bomb).');
    }
    offset += 46 + view.getUint16(offset + 28, true)
      + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  }
}

function detectSeparator(line: string): string {
  const counts = [';', ',', '\t'].map((sep) => line.split(sep).length);
  return [';', ',', '\t'][counts.indexOf(Math.max(...counts))] ?? ';';
}

/**
 * Parseur CSV complet (audit : validation des champs quotés) : guillemets,
 * guillemets échappés "", séparateur et retours à la ligne dans les champs
 * quotés. Un guillemet non fermé est toléré jusqu'à la fin du fichier
 * (les lignes concernées échoueront à la validation des relevés).
 */
export function parseCsvRows(text: string, separator: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const pushField = (): void => { row.push(field); field = ''; };
  const pushRow = (): void => {
    pushField();
    if (row.some((c) => c.trim() !== '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === separator) {
      pushField();
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      pushRow();
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) pushRow();
  return rows;
}

export function parseCsvText(text: string, fileName: string): ImportReport {
  const clean = text.replace(/^﻿/, '');
  const firstLine = clean.split(/\r\n|\r|\n/, 1)[0] ?? '';
  const separator = detectSeparator(firstLine);
  return rowsToReport(parseCsvRows(clean, separator), fileName, 'csv');
}

function rowsToReport(
  rows: unknown[][], fileName: string, kind: 'csv' | 'xlsx',
): ImportReport {
  const warnings: string[] = [];
  const analyticIndex = findAnalyticHeaderRowIndex(rows);
  const analytic = analyticIndex >= 0;
  const headerIndex = analytic ? analyticIndex : findHeaderRowIndex(rows);
  const headerFound = headerIndex >= 0;
  if (!headerFound) {
    warnings.push('En-tête VMI+ (Date/Mode/Debit) introuvable : indices de colonnes de secours utilisés.');
  }
  const mapping = analytic
    ? analyticColumnMapping(rows[headerIndex]!)
    : columnMapping(
      headerFound ? rows[headerIndex]! : null,
      headerFound && headerIndex >= 1 ? rows[headerIndex - 1]! : null);
  const provenance = analytic ? analyticProvenanceColumns(rows[headerIndex]!) : null;
  if (analytic) {
    warnings.push('Format analytique reconnu (export Vmi2/Vmi3) : colonnes calculées '
      + '(humidité absolue, rosée) ignorées et recalculées, champs absents laissés vides.');
  }
  const dataRows = headerFound ? rows.slice(headerIndex + 1) : rows;
  if (dataRows.length > IMPORT_LIMITS.maxRows) {
    throw new Error(`Import refusé : ${dataRows.length} lignes (limite ${IMPORT_LIMITS.maxRows}).`);
  }
  const parsed: VmiRecord[] = [];
  let invalid = 0;
  for (const cells of dataRows) {
    const record = recordFromCells(cells, mapping, 'import');
    // Export analytique : une ligne sans aucune mesure température/
    // humidité (ligne décalée constatée le 14/12/2026, régime « 7,37 »)
    // n'est pas un relevé, même si un nombre traîne en colonne régime.
    const noMeasure = analytic && record !== null && [
      record.salonTemp, record.salonHumidity, record.probeTemp, record.probeHumidity,
      record.incomingTemp, record.incomingHumidity, record.outdoorTemp,
    ].every((v) => v === null);
    if (!record || noMeasure) { invalid++; continue; }
    if (provenance) {
      const rawDate = provenance.rawDate >= 0
        ? String(cells[provenance.rawDate] ?? '').trim() : '';
      if (rawDate) record.rawDate = rawDate;
      if (provenance.reconstructed >= 0) {
        record.reconstructed = String(cells[provenance.reconstructed] ?? '')
          .trim().toLowerCase() === 'oui';
      }
      if (provenance.assistantAbsent >= 0
        && String(cells[provenance.assistantAbsent] ?? '').trim().toLowerCase() === 'oui') {
        record.assistantAbsent = true;
      }
    }
    parsed.push(record);
  }
  if (!headerFound && parsed.length === 0) {
    throw new Error('Format non reconnu : ni export VMI+ (en-tête Date/Mode/Debit), '
      + 'ni export analytique Vmi2/Vmi3 (date_heure/salon_temp_C/air_entrant_temp_C). '
      + 'Aucun relevé importé, fichier original archivé tel quel.');
  }
  // Doublons exacts dans le fichier même : un seul exemplaire gardé.
  // (Le double import du même fichier est dédupliqué à l'enregistrement,
  // voir saveImportedRecords ; les contradictoires restent pour
  // mergeRecords.)
  const ambiguousDates = parsed.filter((r) => r.ambiguousLocalTime).length;
  if (ambiguousDates > 0) {
    warnings.push(`${ambiguousDates} heure(s) ambiguë(s) au changement d’heure : `
      + 'première occurrence retenue, incertitude signalée dans le rapport.');
  }
  const { records, duplicates } = dedupeRecords(parsed);
  if (duplicates > 0) {
    warnings.push(`${duplicates} doublon(s) exact(s) dans le fichier ignoré(s).`);
  }
  if (kind === 'xlsx') {
    warnings.push('Dates XLSX : cellules date lues en sériel Excel (même date calendaire quel que soit le format d’affichage FR/US), dates texte lues JJ/MM/AAAA.');
  }
  return {
    fileName, kind, totalRows: dataRows.length, imported: records.length,
    invalid, ambiguousDates, headerFound, warnings, records,
  };
}

export interface SheetJs {
  read(data: ArrayBuffer, options: { type: 'array'; cellDates: boolean }): {
    SheetNames: string[];
    Sheets: Record<string, unknown>;
  };
  utils: { sheet_to_json(sheet: unknown, options: object): unknown[][] };
}

let sheetJsPromise: Promise<SheetJs> | null = null;

function loadSheetJs(): Promise<SheetJs> {
  if (!sheetJsPromise) {
    sheetJsPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `${import.meta.env.BASE_URL}vendor/xlsx.full.min.js`;
      script.integrity = 'sha384-EnyY0/GSHQGSxSgMwaIPzSESbqoOLSexfnSMN2AP+39Ckmn92stwABZynq1JyzdT';
      script.onload = () => {
        const xlsx = (window as unknown as { XLSX?: SheetJs }).XLSX;
        if (xlsx) resolve(xlsx);
        else reject(new Error('SheetJS chargé mais introuvable.'));
      };
      script.onerror = () => { sheetJsPromise = null; reject(new Error('Échec du chargement de SheetJS.')); };
      document.head.appendChild(script);
    });
  }
  return sheetJsPromise;
}

/**
 * Sériel Excel -> texte JJ/MM/AAAA hh:mm:ss (heure murale naïve).
 * 25 569 = sériel du 1er janvier 1970 (bug du 29/02/1900 d'Excel déjà
 * absorbé pour toute date postérieure à février 1900). Les composantes
 * UTC du résultat sont l'heure murale stockée dans la cellule : le
 * texte produit est ensuite relu comme heure locale par parseVmiDate,
 * exactement comme une date texte JJ/MM/AAAA. Le format d'affichage de
 * la cellule (JJ/MM/AAAA en locale FR, MM/JJ/AAAA en locale US) n'entre
 * jamais en jeu : SheetJS en `raw: true` rend le sériel, pas le texte
 * formaté. Plage acceptée 20 000-80 000 (1954-2119) : hors plage, la
 * cellule n'est pas une date VMI plausible et la ligne sera invalide.
 */
export function excelSerialToText(serial: number): string | null {
  if (!Number.isFinite(serial) || serial <= 20_000 || serial >= 80_000) return null;
  const date = new Date(Math.round((serial - 25_569) * 86_400_000));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()} `
    + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

/**
 * Lignes XLSX brutes (sortie `sheet_to_json` en `raw: true`) -> rapport.
 * Seule la colonne date (repérée par l'en-tête, repli indice 0) est
 * convertie quand elle contient un sériel numérique — ou un sériel en
 * texte, ou un objet Date si SheetJS en rend un. L'ancien code
 * convertissait toute cellule égale à la première de la ligne (une
 * autre colonne de même valeur était corrompue, une date hors colonne 0
 * jamais convertie), puis relisait le texte JJ/MM produit en mois
 * d'abord : 5 décembre lu 12 mai, 13 décembre rejeté. Les dates texte
 * restent telles quelles et sont lues JJ/MM/AAAA, comme le CSV.
 */
export function xlsxRowsToReport(rows: unknown[][], fileName: string): ImportReport {
  const analyticIndex = findAnalyticHeaderRowIndex(rows);
  const headerIndex = analyticIndex >= 0 ? analyticIndex : findHeaderRowIndex(rows);
  const mapping = analyticIndex >= 0
    ? analyticColumnMapping(rows[analyticIndex]!)
    : columnMapping(
      headerIndex >= 0 ? rows[headerIndex]! : null,
      headerIndex >= 1 ? rows[headerIndex - 1]! : null);
  const normalized = rows.map((row) => {
    const cell = row[mapping.date];
    let text: string | null = null;
    if (typeof cell === 'number') {
      text = excelSerialToText(cell);
    } else if (cell instanceof Date) {
      text = excelSerialToText(cell.getTime() / 86_400_000 + 25_569);
    } else if (typeof cell === 'string' && /^\d+(\.\d+)?$/.test(cell.trim())) {
      text = excelSerialToText(Number(cell.trim()));
    }
    if (text === null) return row;
    const copy = [...row];
    copy[mapping.date] = text;
    return copy;
  });
  return rowsToReport(normalized, fileName, 'xlsx');
}

/** Cœur testable de parseXlsx : SheetJS injecté (vendorisé en prod). */
export function parseXlsxBuffer(
  buffer: ArrayBuffer, fileName: string, xlsx: SheetJs,
): ImportReport {
  assertXlsxBudget(buffer);
  // cellDates: false + raw: true : les cellules date arrivent en sériel
  // numérique, indépendamment de leur format d'affichage FR/US.
  const workbook = xlsx.read(buffer, { type: 'array', cellDates: false });
  const firstSheet = workbook.Sheets[workbook.SheetNames[0] ?? ''];
  if (!firstSheet) throw new Error('Classeur XLSX sans feuille lisible.');
  const rows = xlsx.utils.sheet_to_json(firstSheet, { header: 1, raw: true, defval: '' });
  return xlsxRowsToReport(rows, fileName);
}

export async function parseXlsx(buffer: ArrayBuffer, fileName: string): Promise<ImportReport> {
  assertXlsxBudget(buffer);
  return parseXlsxBuffer(buffer, fileName, await loadSheetJs());
}

export async function importFile(file: File): Promise<ImportReport> {
  const name = file.name;
  if (/\.csv$/i.test(name)) {
    if (file.size > IMPORT_LIMITS.csvBytes) throw new Error('CSV refusé : plus de 5 Mio.');
    return parseCsvText(await file.text(), name);
  }
  if (/\.xlsx$/i.test(name)) {
    if (file.size > IMPORT_LIMITS.xlsxBytes) throw new Error('XLSX refusé : plus de 10 Mio.');
    return parseXlsx(await file.arrayBuffer(), name);
  }
  throw new Error('Format non pris en charge : CSV ou XLSX VMI+ uniquement (.xls non lu).');
}
