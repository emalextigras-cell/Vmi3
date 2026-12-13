import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  excelSerialToText, parseCsvRows, parseCsvText, parseXlsxBuffer, xlsxRowsToReport,
  type SheetJs,
} from './import';

describe('parseur CSV quoté (audit)', () => {
  it('champs quotés : séparateur, guillemets échappés, retour ligne interne', () => {
    const rows = parseCsvRows('a;"b;c";"d""e"\n1;"ligne1\nligne2";3\n', ';');
    expect(rows).toEqual([['a', 'b;c', 'd"e'], ['1', 'ligne1\nligne2', '3']]);
  });
  it('CRLF, lignes vides ignorées, guillemet non fermé toléré', () => {
    expect(parseCsvRows('a;b\r\n\r\n1;2', ';')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsvRows('a;"b', ';')).toEqual([['a', 'b']]);
  });
  it('export VMI+ quoté importé comme le non-quoté', () => {
    const header = 'Date;Event;Vol(m3);mode;Debit';
    const line = '"13/12/2026 08:12:23";35;337;1;121';
    const report = parseCsvText(`${header}\n${line}\n`, 'test.csv');
    expect(report.headerFound).toBe(true);
    expect(report.imported).toBe(1);
    expect(report.records[0]!.airflow).toBe(121);
  });
});

/** Sériel Excel d'une heure murale (25569 = 01/01/1970). */
const serial = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s) / 86_400_000 + 25_569;

describe('import XLSX : dates sérielles Excel (audit externe, point 2)', () => {
  it('sériels réels : 5 décembre reste 5 décembre, 13 décembre accepté', () => {
    // Régression : l'ancien code convertissait le sériel en texte
    // JJ/MM/AAAA puis le relisait mois d'abord (5 déc -> 12 mai,
    // 13 déc -> mois 13 rejeté).
    expect(serial(2026, 12, 5, 8, 12, 23)).toBeCloseTo(46361.341932870375, 9);
    expect(serial(2026, 12, 13, 8, 12, 23)).toBeCloseTo(46369.341932870375, 9);
    expect(excelSerialToText(46361.341932870375)).toBe('05/12/2026 08:12:23');
    expect(excelSerialToText(46369.341932870375)).toBe('13/12/2026 08:12:23');
    const report = xlsxRowsToReport([
      ['Date', 'Event', 'Vol(m3)', 'mode', 'Debit'],
      [46361.341932870375, 35, 337, 1, 121],
      [46369.341932870375, 35, 337, 1, 122],
    ], 'fabrique.xlsx');
    expect(report.imported).toBe(2);
    expect(report.invalid).toBe(0);
    const [dec5, dec13] = report.records;
    expect(dec5!.rawDate).toBe('05/12/2026 08:12:23');
    expect(new Date(dec5!.t).getMonth()).toBe(11);
    expect(new Date(dec5!.t).getDate()).toBe(5);
    expect(new Date(dec13!.t).getMonth()).toBe(11);
    expect(new Date(dec13!.t).getDate()).toBe(13);
    expect(report.warnings.join(' ')).not.toContain('mois d’abord');
  });

  it('dates texte XLSX lues JJ/MM/AAAA (français), comme le CSV', () => {
    const report = xlsxRowsToReport([
      ['Date', 'Event', 'Vol(m3)', 'mode', 'Debit'],
      ['05/12/2026 09:00:00', 35, 337, 1, 121],
      ['13/12/2026 09:00:00', 35, 337, 1, 122],
    ], 'texte.xlsx');
    expect(report.imported).toBe(2);
    expect(new Date(report.records[0]!.t).getDate()).toBe(5);
    expect(new Date(report.records[0]!.t).getMonth()).toBe(11);
    expect(new Date(report.records[1]!.t).getDate()).toBe(13);
  });

  it('seule la colonne date est convertie, même hors colonne 0', () => {
    // Date en colonne 1 (en-tête), et une autre colonne portant par
    // hasard la même valeur que le sériel : elle ne doit pas être
    // transformée en texte de date.
    const report = xlsxRowsToReport([
      ['Event', 'Date', 'Vol(m3)', 'mode', 'Debit'],
      [35, serial(2026, 12, 13, 8), serial(2026, 12, 13, 8), 1, 121],
    ], 'decale.xlsx');
    expect(report.imported).toBe(1);
    expect(new Date(report.records[0]!.t).getDate()).toBe(13);
    expect(report.records[0]!.volume).toBeCloseTo(serial(2026, 12, 13, 8));
  });

  it('classeur XLSX fabriqué : formats d’affichage FR et US, même date lue', () => {
    // Vrai fichier XLSX construit avec le SheetJS vendorisé de l'app :
    // cellule date formatée dd/mm/yyyy (FR) pour le 5 décembre,
    // mm/dd/yyyy (US) pour le 13 décembre, plus deux dates texte.
    // En raw:true SheetJS rend le sériel : la locale d'affichage ne
    // doit rien changer à la date calendaire importée.
    const vendor = readFileSync(
      new URL('../../public/vendor/xlsx.full.min.js', import.meta.url), 'utf8');
    const context: Record<string, unknown> = { console, setTimeout, clearTimeout };
    context.window = context;
    context.self = context;
    runInContext(vendor, createContext(context));
    const xlsx = context.XLSX as SheetJs & {
      utils: SheetJs['utils'] & {
        aoa_to_sheet(rows: unknown[][]): Record<string, { z?: string }>;
        book_new(): unknown;
        book_append_sheet(book: unknown, sheet: unknown, name: string): void;
      };
      write(book: unknown, options: object): ArrayBuffer;
    };
    const sheet = xlsx.utils.aoa_to_sheet([
      ['Date', 'Event', 'Vol(m3)', 'mode', 'Debit'],
      [serial(2026, 12, 5, 8, 12, 23), 35, 337, 1, 121],
      [serial(2026, 12, 13, 8, 12, 23), 35, 337, 1, 122],
      ['05/12/2026 09:00:00', 35, 337, 1, 123],
      ['13/12/2026 09:00:00', 35, 337, 1, 124],
    ]);
    sheet.A2!.z = 'dd/mm/yyyy hh:mm:ss';
    sheet.A3!.z = 'mm/dd/yyyy hh:mm:ss';
    const book = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(book, sheet, 'Feuille1');
    const buffer = xlsx.write(book, { type: 'array', bookType: 'xlsx' });

    const report = parseXlsxBuffer(buffer, 'fabrique.xlsx', xlsx);
    expect(report.headerFound).toBe(true);
    expect(report.imported).toBe(4);
    expect(report.invalid).toBe(0);
    const days = report.records.map((r) => [
      new Date(r.t).getDate(), new Date(r.t).getMonth() + 1, r.airflow,
    ]);
    expect(days).toEqual([[5, 12, 121], [13, 12, 122], [5, 12, 123], [13, 12, 124]]);
  });
});

describe('import : doublons exacts', () => {
  it('même relevé deux fois dans le fichier : un seul importé, signalé', () => {
    const header = 'Date;Event;Vol(m3);mode;Debit';
    const line = '13/12/2026 08:12:23;35;337;1;121';
    const report = parseCsvText(`${header}\n${line}\n${line}\n`, 'double.csv');
    expect(report.totalRows).toBe(2);
    expect(report.imported).toBe(1);
    expect(report.warnings.join(' ')).toContain('doublon');
  });
  it('même horodatage, valeurs différentes : conservés (fusion tranchera)', () => {
    const header = 'Date;Event;Vol(m3);mode;Debit';
    const report = parseCsvText(
      `${header}\n13/12/2026 08:12:23;35;337;1;121\n13/12/2026 08:12:23;35;337;1;999\n`,
      'contradictoire.csv');
    expect(report.imported).toBe(2);
  });
});
