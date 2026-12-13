import { describe, expect, it } from 'vitest';
import { parseCsvRows, parseCsvText } from './import';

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
