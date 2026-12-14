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

describe('import : export analytique ancien format (fichier réel d’Alexis, 14/12/2026)', () => {
  // Extrait exact de vmi-historique-2026-11-12_6_qq59.csv (BOM, CRLF,
  // dates ISO, décimales virgule) + sa ligne décalée du 12/11 20:03,
  // sans aucune mesure température/humidité.
  const header = 'date_heure;salon_temp_C;salon_HR_pct;salon_HA_g_m3;salon_rosee_C;'
    + 'sonde1_temp_C;sonde1_HR_pct;air_entrant_temp_C;air_entrant_HR_pct;'
    + 'air_entrant_HA_g_m3;regime_tr_min;filtre_jours_usage;jours_fonctionnement';
  const lines = [
    '2026-03-11 16:57:50;25,4;40;9,4;10,82;7,2;72;7,1;72;5,61;1366;165;',
    '2026-03-11 17:01:23;25,4;40;9,4;10,82;7,1;72;7,1;73;5,69;1367;165;',
    '2026-11-12 20:03:59;;;;;;;;;;7,37;10,4;188',
  ];
  it('reconnu : mesures mappées, champs absents null, ligne sans mesure invalide', () => {
    const report = parseCsvText(`\uFEFF${[header, ...lines, lines[0]].join('\r\n')}\r\n`, 'ancien.csv');
    expect(report.headerFound).toBe(true);
    expect(report.totalRows).toBe(4);
    expect(report.imported).toBe(2); // doublon exact écarté, ligne décalée invalide
    expect(report.invalid).toBe(1);
    const first = report.records[0]!;
    expect(first.salonTemp).toBe(25.4);
    expect(first.salonHumidity).toBe(40);
    expect(first.probeTemp).toBe(7.2);
    expect(first.incomingTemp).toBe(7.1);
    expect(first.incomingHumidity).toBe(72);
    expect(first.rpm).toBe(1366);
    expect(first.filterDays).toBe(165);
    expect(first.durationDays).toBeNull(); // colonne vide dans l’extrait
    // Aucun indice de secours VMI+ ne doit fuiter dans les champs absents.
    expect(first.mode).toBeNull();
    expect(first.airflow).toBeNull();
    expect(first.volume).toBeNull();
    expect(first.outdoorTemp).toBeNull();
    expect(report.warnings.join(' ')).toContain('analytique');
  });
  it('export analytique Vmi3 actuel réimportable (aller-retour)', () => {
    const current = 'date_heure;salon_temp_C;salon_hum_rel_pct;salon_hum_abs_g_m3;'
      + 'salon_point_rosee_C;entrant_temp_C;entrant_hum_rel_pct;entrant_hum_abs_g_m3;'
      + 'delta_hum_abs_g_m3;sonde_p0_temp_C;sonde_p0_hum_rel_pct;exterieur_temp_C;'
      + 'mode_brut;vitesse_code;debit_m3_h;tachy_rpm;pwm;pression_moteur;cons_dp_brut;'
      + 'filtre_compteur_jours;prechauffage_taux_pct;evenement;indice_encrassement_pct;'
      + 'source;date_brute_vmi_plus;date_reconstruite;qualite_placeholder_suspect;'
      + 'champs_exclus_qualite;trmn_C_brut_moyenne_longue_supposee;'
      + 'sonde_p0_hum_abs_constructeur_non_utilisee;entrant_hum_abs_constructeur_non_utilisee;'
      + 'assistant_attenuation_brute_supposee;assistant_absent_att255;version_logicielle_vmi';
    const line = '2026-12-14 11:25:04;20,4;52;9,3;10,1;9,3;99;7,1;2,2;9,3;100;9,3;'
      + '1;3;121;1398;348;11,5;112;206;0;35;90;import;14/12/2026 11:25:04;non;non;;'
      + '6,7;5,7;5,7;;oui;6.4.2';
    const report = parseCsvText(`${current}\n${line}\n`, 'vmi3.csv');
    expect(report.imported).toBe(1);
    const record = report.records[0]!;
    expect(record.airflow).toBe(121);
    expect(record.mode).toBe(1);
    expect(record.filterDays).toBe(206);
    expect(record.rawDate).toBe('14/12/2026 11:25:04');
    expect(record.assistantAbsent).toBe(true);
    expect(record.softwareVersion).toBe('6.4.2');
  });
  it('format inconnu : erreur claire plutôt que 0 relevé silencieux', () => {
    expect(() => parseCsvText('foo;bar\n1;2\n', 'inconnu.csv'))
      .toThrow(/Format non reconnu/);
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
