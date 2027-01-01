import { describe, expect, it } from 'vitest';
import { prepareRows } from './quality';
import { analyzePeriods } from './analysis';
import type { VmiRecord } from './records';
import {
  aiDiagnostic, analyticCsv, analyticCsvBundle, analyticCsvDictionary,
  ANALYTIC_CSV_COLUMNS, ANALYTIC_CSV_SCHEMA_VERSION,
  BACKUP_SOURCE_ARCHIVES_MAX_BYTES, makeBackup, parseBackup, textReport,
  type BackupSourceArchive,
} from './reports';

function record(partial: Partial<VmiRecord>): VmiRecord {
  return {
    t: new Date(2026, 11, 13, 8).getTime(), rawDate: '13/12/2026 08:00:00',
    reconstructed: false, event: 0, mode: 1, consRes: 4, consHydroR: 0,
    consTmax: 25, seasonCode: 1, systemStateCode: 4, failureCode: 0,
    speedCode: 3, airflow: 121, rpm: 1592, pwm: 397, volume: 337,
    durationDays: 219, filterIndexPct: 90, motorPressure: 11.3, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null,
    outdoorTemp: 9.2, probeTemp: 9.3, probeHumidity: 100,
    incomingTemp: 9.2, incomingHumidity: 100, salonTemp: 18.4,
    salonHumidity: 53, source: 'import', ...partial,
  };
}

function csvCells(csv: string): { header: string[]; rows: string[][] } {
  const lines = csv.replace(/^﻿/, '').trimEnd().split('\r\n');
  return {
    header: lines[0]!.split(';'),
    rows: lines.slice(1).map((l) => l.split(';')),
  };
}

describe('CSV analytique : qualité (audit externe, point 5)', () => {
  it('placeholder 20 °C/50 % : cellules T/HR vides et flag explicite', () => {
    const placeholder = record({
      salonTemp: 20, salonHumidity: 50, probeTemp: 20, probeHumidity: 50,
      incomingTemp: 20, incomingHumidity: 50,
    });
    const normal = record({ t: new Date(2026, 11, 13, 9).getTime() });
    const { rows } = prepareRows([placeholder, normal]);
    const { header, rows: cells } = csvCells(analyticCsv(rows));
    const col = (name: string): number => header.indexOf(name);
    expect(col('qualite_placeholder_suspect')).toBeGreaterThan(0);
    expect(col('champs_exclus_qualite')).toBeGreaterThan(0);
    const [bad, good] = cells;
    // Aucune valeur placeholder présentée comme mesure.
    for (const name of ['salon_temp_C', 'salon_hum_rel_pct', 'entrant_temp_C',
      'entrant_hum_rel_pct', 'sonde_p0_temp_C', 'sonde_p0_hum_rel_pct',
      'exterieur_temp_C', 'salon_hum_abs_g_m3', 'delta_hum_abs_g_m3']) {
      expect(bad![col(name)], name).toBe('');
    }
    expect(bad![col('qualite_placeholder_suspect')]).toBe('oui');
    // Les champs non T/HR restent, qualifiés par le flag.
    expect(bad![col('debit_m3_h')]).toBe('121');
    // Ligne normale inchangée.
    expect(good![col('salon_temp_C')]).toBe('18,4');
    expect(good![col('qualite_placeholder_suspect')]).toBe('non');
    expect(good![col('champs_exclus_qualite')]).toBe('');
  });

  it('champ exclu (implausible) : cellule vide + nom de colonne signalé', () => {
    const { rows } = prepareRows([record({ salonTemp: 99 })]);
    const { header, rows: cells } = csvCells(analyticCsv(rows));
    const col = (name: string): number => header.indexOf(name);
    expect(cells[0]![col('salon_temp_C')]).toBe('');
    expect(cells[0]![col('qualite_placeholder_suspect')]).toBe('non');
    expect(cells[0]![col('champs_exclus_qualite')]).toContain('salon_temp_C');
    // Le reste du relevé n'est pas sacrifié.
    expect(cells[0]![col('entrant_temp_C')]).toBe('9,2');
  });

  it('schéma v2 : saison et epoch ajoutés en fin, dictionnaire complet', () => {
    const { rows } = prepareRows([record({ seasonCode: 2 })]);
    const { header, rows: cells } = csvCells(analyticCsv(rows));
    expect(header).toEqual([...ANALYTIC_CSV_COLUMNS]);
    expect(header.at(-2)).toBe('saison_code_brut');
    expect(header.at(-1)).toBe('horodatage_epoch_ms');
    expect(cells[0]!.at(-2)).toBe('2');
    expect(cells[0]!.at(-1)).toBe(String(rows[0]!.record.t));

    const metadata = {
      exportedAt: new Date('2026-12-19T20:26:13.000Z'),
      appVersion: '0.6.0', appBuild: 148, timeZone: 'Europe/Paris',
    };
    const dictionary = analyticCsvDictionary(rows, metadata);
    expect(dictionary).toContain(`Schéma CSV : version ${ANALYTIC_CSV_SCHEMA_VERSION}`);
    expect(dictionary).toContain('Version d’application : 0.6.0, build Android 148');
    expect(dictionary).toContain('evenement | Code événement brut. Chez Alexis');
    expect(dictionary).toContain('35 probable relevé hors cycle');
    expect(dictionary).toContain('très probablement en g/kg');
    for (const column of ANALYTIC_CSV_COLUMNS) {
      expect(dictionary, column).toContain(`| ${column} |`);
    }

    const bundle = new Uint8Array(analyticCsvBundle(rows, metadata));
    const text = new TextDecoder().decode(bundle);
    expect(bundle.slice(0, 4)).toEqual(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    expect(text).toContain('vmi-analytique.csv');
    expect(text).toContain('vmi-analytique-dictionnaire.md');
    expect(text).toContain('Dictionnaire du CSV analytique Vmi3');
  });
});

const archive = (partial: Partial<BackupSourceArchive> = {}): BackupSourceArchive => ({
  sha256: 'abc123', fileName: 'export-vmi-plus.csv', importedAt: 1_700_000_000_000,
  size: 4, base64: 'QUJDRA==', ...partial,
});

describe('sauvegarde manuelle : archives sources et manifeste', () => {
  it('sans archives fournies : manifeste dit explicitement non incluses', () => {
    const backup = makeBackup([record({})], ['ligne'], 'Date;');
    expect(backup.sourceArchives).toEqual([]);
    expect(backup.contents).toMatchObject({
      importedRecords: 1, historyLines: 1, sourceArchives: 0,
    });
    expect(backup.contents.excluded.join(' ')).toContain('Archives sources');
    expect(backup.contents.excluded.join(' ')).toContain('non incluses');
    const restored = parseBackup(JSON.stringify(backup));
    expect(restored.sourceArchives).toEqual([]);
    expect(restored.excluded.join(' ')).toContain('non incluses');
  });

  it('statut partiel/abandonné préservé, ancien format jamais certifié', () => {
    const backup = makeBackup([], [
      { line: 'partielle', partial: true, abandoned: true },
      { line: 'certifiee', partial: false },
    ], null, []);
    expect(backup.version).toBe(7);
    expect(parseBackup(JSON.stringify(backup)).historyRows).toEqual([
      { line: 'partielle', partial: true, abandoned: true },
      { line: 'certifiee', partial: false },
    ]);
    const legacy = parseBackup(JSON.stringify({
      schema: 'vmi3-backup', version: 4, importedRecords: [],
      historyLines: ['ancienne'], historyHeader: null,
    }));
    expect(legacy.historyRows).toEqual([{ line: 'ancienne', partial: true }]);
  });

  it('archives fournies sous le plafond : incluses et restaurées', () => {
    const backup = makeBackup([record({})], [], null, [archive()]);
    expect(backup.sourceArchives).toHaveLength(1);
    expect(backup.contents.sourceArchives).toBe(1);
    expect(backup.contents.excluded.join(' ')).toContain('Réglages non inclus');
    const restored = parseBackup(JSON.stringify(backup));
    expect(restored.sourceArchives).toEqual([archive()]);
    expect(restored.settings).toBeNull();
    expect(restored.excluded.join(' ')).toContain('Réglages');
  });

  it('aucune archive existante ([] explicite) : réglages et journal absents signalés', () => {
    const backup = makeBackup([], [], null, []);
    expect(backup.contents.excluded).toHaveLength(2);
    expect(backup.contents.excluded[0]).toContain('Réglages non inclus');
    expect(backup.contents.excluded[1]).toContain('Journal des décisions non inclus');
  });

  it('archives au-delà du plafond : exclues, manifeste chiffré', () => {
    const huge = archive({
      size: BACKUP_SOURCE_ARCHIVES_MAX_BYTES + 3,
      base64: 'QUJD'.repeat(Math.floor(BACKUP_SOURCE_ARCHIVES_MAX_BYTES / 3) + 2),
    });
    const backup = makeBackup([record({})], [], null, [huge]);
    expect(backup.sourceArchives).toEqual([]);
    expect(backup.contents.excluded.join(' ')).toContain('partageable');
    expect(backup.contents.sourceArchivesExcluded).toBe(1);
    expect(backup.importedRecords).toHaveLength(1);
  });

  it('restauration : archive invalide ou mensongère écartée', () => {
    const backup = makeBackup([], [], null, [archive()]);
    const tampered = JSON.parse(JSON.stringify(backup)) as Record<string, unknown>;
    tampered.sourceArchives = [
      archive({ sha256: '' }),
      archive({ base64: 'pas du base64 !!!' }),
      archive({ size: 1, base64: 'QUJD'.repeat(Math.floor(BACKUP_SOURCE_ARCHIVES_MAX_BYTES / 3) + 2) }),
      archive(),
    ];
    const restored = parseBackup(JSON.stringify(tampered));
    expect(restored.sourceArchives).toEqual([archive()]);
    expect(restored.report.rejected.sourceArchives).toBe(3);
  });

  it('ancienne sauvegarde v4 sans manifeste : exclusion signalée', () => {
    const restored = parseBackup(JSON.stringify({
      schema: 'vmi3-backup', version: 4, exportedAt: '2026-12-13T00:00:00Z',
      importedRecords: [record({})], historyLines: [], historyHeader: null,
    }));
    expect(restored.importedRecords).toHaveLength(1);
    expect(restored.excluded.join(' ')).toContain('non incluses');
  });
});

describe('sauvegarde v7 : réglages, inclusion partielle, bilan restauration', () => {
  const settings = {
    thresholds: {
      minOutdoorTempC: 5, minSalonTempC: 19, maxSalonRhPct: 65,
      maxIncomingRhPct: 95, mode3DeltaHa: 2.5,
    },
    analysisFloor: { enabled: true, date: '2026-10-11' },
    clockJournal: [{
      receivedAt: 1_700_000_000_000, rawDate: '14/11/2023 22:13:20',
      rawTimestamp: 1_700_000_000_000, durationDays: 200,
      timeOfDayAdvanceMinutes: 94,
    }],
  };

  it('inclut seuils, plancher et journal d’horloge, manifeste explicite', () => {
    const backup = makeBackup([], [], null, [], settings, [],
      { executions: [], lines: [] });
    expect(backup.version).toBe(7);
    expect(backup.contents.settingsIncluded).toBe(true);
    expect(backup.contents.excluded).toEqual([]);
    const restored = parseBackup(JSON.stringify(backup));
    expect(restored.settings).toEqual(settings);
    expect(makeBackup([], ['h'], null, [], settings, ['Imports illisibles non inclus.']).contents.excluded).toContain('Imports illisibles non inclus.');
    expect(restored.report.manifestDiscrepancies).toEqual([]);
  });

  it('inclut les archives partiellement et chiffre les exclues', () => {
    const small = archive();
    const huge = archive({
      sha256: 'def456', size: 21 * 1024 * 1024,
      base64: 'QUJD'.repeat(7 * 1024 * 1024),
    });
    const backup = makeBackup([], [], null, [small, huge], settings);
    expect(backup.sourceArchives).toEqual([small]);
    expect(backup.contents.sourceArchivesExcluded).toBe(1);
    expect(backup.contents.sourceArchivesExcludedBytes).toBe(huge.size);
    expect(JSON.stringify(backup, null, 2).length)
      .toBeLessThan(30 * 1024 * 1024);
  });

  it('compte rejets, doublons et écarts au manifeste', () => {
    const backup = makeBackup([record({})], ['a'], null, [archive()], settings);
    const tampered = JSON.parse(JSON.stringify(backup)) as Record<string, unknown>;
    tampered.importedRecords = [record({}), record({}), { invalide: true }];
    tampered.historyRows = [{ line: 'a', partial: false }, { line: 42 }];
    tampered.historyLines = ['a', 42];
    tampered.sourceArchives = [archive(), archive({ size: 999 })];
    (tampered.contents as Record<string, unknown>).sourceArchives = 7;
    const restored = parseBackup(JSON.stringify(tampered));
    expect(restored.report.rejected.importedRecords).toBe(1);
    expect(restored.report.rejected.historyRows).toBe(2);
    expect(restored.report.rejected.sourceArchives).toBe(1);
    expect(restored.report.duplicates.importedRecords).toBe(1);
    expect(restored.report.manifestDiscrepancies.join(' ')).toContain('archives');
  });

  it('journal des décisions inclus, invalides comptées, absent dit', () => {
    const line = {
      schema: 2, lineId: 'exec-x:1:2', executionId: 'exec-x',
      announcedAtMs: 1, startMs: 2, endMs: 3, mode: 2,
      categorie: 'franche', reference: true, headline: 'Fenêtre.',
      category: 'mode2', blockerCategories: [], pause: false,
      outcome: 'en_attente', salonProfileCountMin: 3,
      salonProfileHoursUsed: 3, hoursCount: 1,
    };
    const backup = makeBackup([], [], null, [], settings, [], {
      executions: [], lines: [line as never],
    });
    expect(backup.contents.decisionJournalLines).toBe(1);
    const tampered = JSON.parse(JSON.stringify(backup)) as Record<string, unknown>;
    (tampered.decisionJournal as Record<string, unknown>).lines =
      [line, { schema: 99 }];
    const restored = parseBackup(JSON.stringify(tampered));
    expect(restored.decisionJournal.lines).toHaveLength(1);
    expect(restored.report.rejected.decisionJournal).toBe(1);
    // Voisin sain : sans journal fourni, exclusion dite en clair.
    const without = makeBackup([], [], null, [], settings);
    expect(without.contents.excluded.join(' '))
      .toContain('Journal des décisions non inclus');
    const restoredWithout = parseBackup(JSON.stringify(without));
    expect(restoredWithout.decisionJournal.lines).toEqual([]);
    expect(restoredWithout.excluded.join(' '))
      .toContain('Journal des décisions non inclus');
  });

  it('refuse les listes au-delà des bornes avant déduplication', () => {
    expect(() => parseBackup(JSON.stringify({
      schema: 'vmi3-backup', version: 6,
      importedRecords: Array.from({ length: 200_001 }, () => ({})),
    }))).toThrow('limite de sécurité');
  });
});

describe('sauvegarde/restauration : doublons exacts', () => {
  it('makeBackup déduplique relevés et lignes', () => {
    const backup = makeBackup([record({}), record({})], ['a', 'a', 'b'], null, []);
    expect(backup.importedRecords).toHaveLength(1);
    expect(backup.historyLines).toEqual(['a', 'b']);
    expect(backup.contents.importedRecords).toBe(1);
  });
  it('parseBackup déduplique une sauvegarde déjà gonflée', () => {
    const backup = makeBackup([record({})], ['a'], null, []);
    const bloated = {
      ...backup,
      importedRecords: [record({}), record({}), record({ salonTemp: 19 })],
      historyLines: ['a', 'a'],
    };
    const restored = parseBackup(JSON.stringify(bloated));
    // Doublon exact écarté ; même horodatage valeur différente conservé.
    expect(restored.importedRecords).toHaveLength(2);
    expect(restored.historyLines).toEqual(['a']);
  });
});


describe('restauration sauvegarde ancien format v2 (fichier réel d’Alexis, 14/12/2026)', () => {
  it('hist migré, factoryTest écartés et signalés, archives contentBase64 conservées', () => {
    // Extrait de vmi-sauvegarde-2026-12-04__2__7_wjtc.json : app
    // vmi-purevent, version 2, hist/live/meta/sourceArchives/
    // stateTelemetry, champs bruts *Raw, archives contentBase64.
    const histEntry = {
      t: 1523510642000, rk: '12/04/2018 07:24:02', eventRaw: 0, volumeRaw: 337,
      vmiModeRaw: 1, consResRaw: 4, consHydroRRaw: 0, consTmaxRaw: 25,
      motorPressureRaw: 11.2, operatingPctRaw: 0, d: 159, seasonRaw: 2,
      systemStateRaw: 4, failureRaw: 0, st: 19.6, tExt: 15.3, sh: 72,
      t1: 15.4, h1: 97, vmiAbsP0: 10.39, te: 15.3, he: 98, vmiAbsP1: 10.43,
      rpm: 1418, fil: 144, filterIndexPct: 90, vmiSpeedRaw: 3, debit: 121,
      consDpRaw: 112, vmiPwmRaw: 352, vit: null, boost: null, hol: null,
      factoryTest: true,
    };
    const normal = {
      ...histEntry, t: new Date(2026, 11, 4, 20, 4, 7).getTime(),
      rk: '04/12/2026 20:04:07', d: 210, fil: 196, factoryTest: undefined,
    };
    const backup = {
      app: 'vmi-purevent', version: 2, exportedAt: '2026-12-04T19:09:38.430Z',
      hist: [histEntry, normal, normal], live: [], meta: { lastSync: 1 },
      sourceArchives: [{
        schemaVersion: 1, id: 'abc', sha256: 'abc123',
        fileName: '00_A0_50_48_B4_A3-2026-11-13-18_38.csv', mimeType: 'text/csv',
        size: 4, format: 'csv', importedAt: '2026-12-03T14:08:42.842Z',
        contentBase64: 'QUJDRA==',
      }],
      stateTelemetry: [{ t: 1, airflowM3h: 121 }],
    };
    const restored = parseBackup(JSON.stringify(backup));
    expect(restored.origin).toContain('v2');
    // Doublon exact écarté, factoryTest non migré (signalé ci-dessous).
    expect(restored.importedRecords).toHaveLength(1);
    const migrated = restored.importedRecords[0]!;
    expect(migrated.rawDate).toBe('04/12/2026 20:04:07');
    expect(migrated.event).toBe(0);
    expect(migrated.mode).toBe(1);
    expect(migrated.consRes).toBe(4);
    expect(migrated.seasonCode).toBe(2);
    expect(migrated.speedCode).toBe(3);
    expect(migrated.pwm).toBe(352);
    expect(migrated.volume).toBe(337);
    expect(migrated.consDp).toBe(112);
    expect(migrated.filterDays).toBe(196);
    expect(migrated.motorPressure).toBe(11.2);
    expect(migrated.preheatDutyPct).toBe(0);
    expect(migrated.probeManufacturerHa).toBe(10.39);
    expect(migrated.incomingManufacturerHa).toBe(10.43);
    expect(restored.sourceArchives).toHaveLength(1);
    expect(restored.sourceArchives[0]!.base64).toBe('QUJDRA==');
    expect(restored.sourceArchives[0]!.importedAt)
      .toBe(Date.parse('2026-12-03T14:08:42.842Z'));
    expect(restored.excluded.join(' ')).toContain('factoryTest');
    expect(restored.excluded.join(' ')).toContain('stateTelemetry');
  });
});

describe('couverture rapport/diagnostic IA : horodatage futur borné', () => {
  it('dernier relevé reconstruit à 12:59 généré à 12:58 : borne plafonnée, brut conservé', () => {
    const now = new Date(2026, 11, 14, 12, 58).getTime();
    const future = record({
      t: new Date(2026, 11, 14, 12, 59, 41).getTime(), reconstructed: true,
      rawDate: '12/06/2018 12:59:41',
    });
    const { rows, quality } = prepareRows([future]);
    const period = {
      medianDeltaHa: null, medianSalonRh: null, medianSalonTemp: null,
      dryingMs: 0, humidifyingMs: 0, neutralMs: 0, gapMs: 0,
      coverage: 'faible', days: 1, verdict: 'test',
    } as never;
    const doc = JSON.parse(aiDiagnostic(rows, quality, period, now));
    expect(doc.coverage.to).toBe('2026-12-14 12:58:00');
    expect(doc.coverage.toRawTimestamp).toBe('2026-12-14 12:59:41');
    expect(doc.coverage.futureTimestampCapped).toBe(true);
    expect(textReport(rows, quality, period, 'stable', now))
      .toContain('couverture bornée à maintenant');
  });
});


describe('diagnostic IA v2', () => {
  it('version 2, seuils, percentiles, tranches, modes et doublons réels', () => {
    const base = new Date(2026, 11, 1, 0).getTime();
    const records = Array.from({ length: 72 }, (_, h) => record({
      t: base + h * 3_600_000, salonTemp: 20, salonHumidity: 50,
      incomingTemp: 8, incomingHumidity: 80,
    }));
    records.push({ ...records[10]! });
    records.push({ ...records[11]!, event: 33 });
    records.push({ ...records[12]!, speedCode: 2, airflow: 74 });
    const { rows, quality } = prepareRows(records);
    const period = analyzePeriods(rows);
    const doc = JSON.parse(aiDiagnostic(rows, quality, period));
    expect(doc.version).toBe(2);
    expect(doc.thresholds).toMatchObject({ deltaHaNoise: 1, dryingShareMin: 0.5 });
    expect(doc.period.verdictCode).toBe('drying');
    expect(doc.period.medianDeltaHa).toBe(doc.deltaHa.p50);
    expect(doc.salonRh.shareAbove50).toBeGreaterThan(0.9);
    expect(doc.incomingRh.shareAbove95).toBe(0);
    expect(doc.byTimeBand).toHaveLength(4);
    expect(doc.byTimeBand.find((b: { band: string }) => b.band === 'evening')?.medianDeltaHa).not.toBeNull();
    expect(doc.byMode[0]).toMatchObject({ mode: 1, nominalAirflowMedian: 121 });
    expect(doc.coverage.realDuplicates).toBe(1);
    expect(JSON.stringify(doc.conventions)).not.toContain('Eco');
    expect(doc.conventions.modePalierDebit).toContain('5 paliers internes');
    expect(doc.conventions.denominators).toContain('shareAbove50 et shareAbove65 portent sur le temps couvert de la sonde salon');
    expect(doc.conventions.denominators).toContain('shareAbove95 sur le temps couvert de la sonde air entrant');
    expect(doc.conventions.denominators).toContain('nominalAirflowMedian est une médiane de relevés, unique exception à la pondération par la durée');
    expect(doc.conventions.denominators).toContain('seuils inclusifs (≥)');
    expect(doc.conventions.denominators).toContain('byMode.records compte tous les relevés du mode, placeholders inclus');
    expect(textReport(rows, quality, period, 'stable')).toContain('franchement plus sec');
  });
});

describe('rapport humain enrichi', () => {
  it('raconte période, hygrométrie, tranches, modes et dernier état sans supposer', () => {
    const base = new Date(2026, 11, 1, 0).getTime();
    const records = Array.from({ length: 96 }, (_, h) => record({
      t: base + h * 3_600_000,
      salonTemp: h % 24 >= 18 ? 22 : 20,
      salonHumidity: h % 24 >= 18 ? 55 : 50,
      incomingTemp: 8, incomingHumidity: 80,
      mode: h % 24 >= 18 && h % 24 < 22 ? 2 : 1,
      airflow: h % 24 >= 18 && h % 24 < 22 ? 151 : 121,
      filterDays: 212, filterIndexPct: 90, preheatDutyPct: 0,
      event: h === 95 ? 35 : 0,
    }));
    const { rows, quality } = prepareRows(records);
    const report = textReport(
      rows, quality, analyzePeriods(rows), 'stable',
      base + 97 * 3_600_000,
      { thresholds: {
        minOutdoorTempC: 5, minSalonTempC: 19, maxSalonRhPct: 65,
        maxIncomingRhPct: 95, mode3DeltaHa: 2.5,
      } },
    );
    expect(report).toContain('## En résumé');
    expect(report).toContain('Période des relevés');
    expect(report).toContain('il y a 2,0 h');
    expect(report).toContain('percentiles pondérés');
    expect(report).toContain('## Selon le moment de la journée');
    expect(report).toContain('Soir (18 h–22 h)');
    expect(report).toContain('Mode brut 2');
    expect(report).toContain('débit nominal médian des relevés 151 m³/h');
    expect(report).toContain('Compteur filtre : 212 jour(s)');
    expect(report).toContain('indice filtre brut 90 %, non interprété');
    expect(report).toContain('Codes événement bruts observés, signification non établie : 0 (95), 35 (1)');
    expect(report).toContain('## Contexte pour analyse IA — hygro-régulation thermique');
    expect(report).toContain('Contexte déclaré par Alexis, non mesuré par ce rapport');
    expect(report).toContain('assistant à environ 1,50 m de hauteur sur le mur opposé');
    expect(report).toContain('P1 : air entrant avant les résistances');
    expect(report).toContain('P0 : sortie des résistances');
    expect(report).toContain('observé inactif ou quasi inactif quand P1 dépasse environ 4 °C');
    expect(report).toContain('Seuils mode 2 en vigueur au moment du rapport');
    expect(report).toContain('salon ≥ 19,5 °C');
    expect(report).toContain('air entrant P1 ≥ 6,0 °C');
    expect(report).toContain('Ce que ce rapport ne sait pas : état allumé ou éteint des poêles');
    expect(report).toContain('Quel est le coût thermique approximatif de ventiler plus');
    expect(report).toContain('## Conclusion honnête');
    expect(report).toContain('Il ne contient ni programme du jour ni verdict sur mesures fraîches');
    expect(report).not.toContain('encrassement mesuré de 90');
  });
});
