/**
 * Import de fichiers VMI+ (CSV, XLSX) — repris de Vmi2 après audit :
 * archivage SHA-256 avant parsing, limites anti zip-bomb (XLSX seulement,
 * correction du blocage .xls de Vmi2), compteurs détaillés, doublons
 * contradictoires exclus, SheetJS 0.20.3 vendorisé chargé paresseusement
 * avec SRI (pas le paquet npm figé en 0.18.5).
 */
import {
  columnMapping, findHeaderRowIndex, recordFromCells, type VmiRecord,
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
  return rowsToReport(parseCsvRows(clean, separator), fileName, 'csv', true);
}

function rowsToReport(
  rows: unknown[][], fileName: string, kind: 'csv' | 'xlsx', dayFirst: boolean,
): ImportReport {
  const warnings: string[] = [];
  const headerIndex = findHeaderRowIndex(rows);
  const headerFound = headerIndex >= 0;
  if (!headerFound) {
    warnings.push('En-tête VMI+ (Date/Mode/Debit) introuvable : indices de colonnes de secours utilisés.');
  }
  const mapping = columnMapping(
    headerFound ? rows[headerIndex]! : null,
    headerFound && headerIndex >= 1 ? rows[headerIndex - 1]! : null);
  const dataRows = headerFound ? rows.slice(headerIndex + 1) : rows;
  if (dataRows.length > IMPORT_LIMITS.maxRows) {
    throw new Error(`Import refusé : ${dataRows.length} lignes (limite ${IMPORT_LIMITS.maxRows}).`);
  }
  const records: VmiRecord[] = [];
  let invalid = 0;
  for (const cells of dataRows) {
    const record = recordFromCells(cells, mapping, 'import', dayFirst);
    if (record) records.push(record);
    else invalid++;
  }
  if (kind === 'xlsx') {
    warnings.push('Dates tableur lues mois d’abord (hypothèse Vmi2 sur l’export VMI+, à revalider sur un export réel).');
  }
  return {
    fileName, kind, totalRows: dataRows.length, imported: records.length,
    invalid, ambiguousDates: 0, headerFound, warnings, records,
  };
}

interface SheetJs {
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

export async function parseXlsx(buffer: ArrayBuffer, fileName: string): Promise<ImportReport> {
  assertXlsxBudget(buffer);
  const xlsx = await loadSheetJs();
  const workbook = xlsx.read(buffer, { type: 'array', cellDates: false });
  const firstSheet = workbook.Sheets[workbook.SheetNames[0] ?? ''];
  if (!firstSheet) throw new Error('Classeur XLSX sans feuille lisible.');
  const rows = xlsx.utils.sheet_to_json(firstSheet, { header: 1, raw: true, defval: '' });
  // Dates numériques Excel : converties en texte JJ/MM/AAAA par recordFromCells
  // uniquement si textuelles ; les cellules date brutes sont converties ici.
  const normalized = rows.map((row) => row.map((cell) => {
    if (typeof cell === 'number' && cell > 20_000 && cell < 80_000
      && String(row[0] ?? '').trim() === String(cell)) {
      const date = new Date(Math.round((cell - 25_569) * 86_400_000));
      const pad = (n: number): string => String(n).padStart(2, '0');
      return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()} `
        + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
    }
    return cell;
  }));
  return rowsToReport(normalized, fileName, 'xlsx', false);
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
