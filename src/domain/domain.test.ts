import { describe, expect, it } from 'vitest';
import { absoluteHumidity, dewPoint, saturationVaporPressure } from './psychrometry';
import { median } from './statistics';
import {
  falseClockExcluded, isEligible, mergeRecords, parseNumber, parseVmiDate,
  recordFromLine, reconstructClock,
} from './records';
import { prepareRows } from './quality';
import { analyzePeriods, estimateFanEnergy, fanPowerW, summarizeByMode, weeklyDiagnostic } from './analysis';
import { assertXlsxBudget, parseCsvText } from './import';
import { analyticCsv, makeBackup, parseBackup } from './reports';
import type { VmiRecord } from './records';

const SAMPLE = '13/12/2026 08:12:23;35;337;1;04;00;28;25;06,4;1;6.4.2;219;01;04;00;'
  + '4225;47;1268;99;11,3;0205;090;03;121;0112;1592;397;10,2;000;000;000;FU;FU;FU;000;00;000;'
  + 'TEXT;INACTIF;9,2;9,3;100;07,18;9,2;100;07,13;OFF;OFF;OFF;;;;;;;;;;;;;OFF;;;;;;OFF;;;;;;'
  + 'OFF;;;;;;OFF;;;;;;OFF;;;;;;OFF;;;;;;OFF;;;;;;OFF;;;;;;OFF;;;;;;ASSIS/01;042EF33A;018,4;053,0;0000;049;';

function record(partial: Partial<VmiRecord>): VmiRecord {
  return {
    t: Date.UTC(2026, 11, 13, 8), rawDate: '13/12/2026 08:00:00', reconstructed: false,
    event: 0, mode: 1, consRes: 4, consHydroR: 0, consTmax: 25, seasonCode: 1, systemStateCode: 4, failureCode: 0, speedCode: 3, airflow: 121, rpm: 1592, pwm: 397, volume: 337,
    durationDays: 219, filterIndexPct: 90, motorPressure: 11.3, filterDays: null, consDp: null, preheatDutyPct: null, bypassPosition: null, trmnC: null, probeManufacturerHa: null, incomingManufacturerHa: null, assistantAttenuation: null, assistantAbsent: false, softwareVersion: null, outdoorTemp: 9.2,
    probeTemp: 9.3, probeHumidity: 100, incomingTemp: 9.2, incomingHumidity: 100,
    salonTemp: 18.4, salonHumidity: 53, source: 'ble', ...partial,
  };
}

describe('psychrométrie', () => {
  it('valeurs de référence 20 °C / 50 %', () => {
    expect(absoluteHumidity(20, 50)).toBeCloseTo(8.62, 1);
    expect(dewPoint(20, 50)).toBeCloseTo(9.26, 1);
  });
  it('sous zéro : coefficients glace, continuité à 0 °C', () => {
    expect(saturationVaporPressure(0)).toBeCloseTo(6.112, 3);
    // Sur glace à -10 °C ≈ 2,60 hPa, contre ≈ 2,87 hPa sur eau surfondue.
    expect(saturationVaporPressure(-10)).toBeCloseTo(2.60, 2);
    expect(absoluteHumidity(-10, 100)).toBeCloseTo(2.14, 2);
    expect(dewPoint(-10, 100)).toBeCloseTo(-10, 1);
    expect(dewPoint(-10, 50)).toBeLessThan(-10);
  });
  it('gardes de domaine', () => {
    expect(absoluteHumidity(20, 101)).toBeNull();
    expect(absoluteHumidity(20, 0)).toBe(0);
    expect(dewPoint(20, 0)).toBeNull();
  });
});

describe('relevés', () => {
  it('parse la ligne réelle d’Alexis aux bons indices', () => {
    const r = recordFromLine(SAMPLE);
    expect(r).not.toBeNull();
    expect(r!.mode).toBe(1);
    expect(r!.airflow).toBe(121);
    expect(r!.rpm).toBe(1592);
    expect(r!.salonTemp).toBeCloseTo(18.4);
    expect(r!.salonHumidity).toBeCloseTo(53);
    expect(r!.incomingTemp).toBeCloseTo(9.2);
    expect(r!.durationDays).toBe(219);
  });
  it('sentinelles -> null, jamais 0', () => {
    expect(parseNumber('OFF')).toBeNull();
    expect(parseNumber('')).toBeNull();
    expect(parseNumber('06,4')).toBeCloseTo(6.4);
  });
  it('date jour d’abord et heure inexistante DST rejetée', () => {
    expect(parseVmiDate('13/12/2026 08:12:23')).not.toBeNull();
    // 29/03/2026 02:30 n'existe pas en Europe/Paris (saut de printemps).
    const paris = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (paris === 'Europe/Paris') expect(parseVmiDate('29/03/2026 02:30:00')).toBeNull();
  });
  it('reconstruction d’horloge 2018 par compteur de jours', () => {
    const anchor = record({ t: new Date(2026, 11, 13, 8).getTime(), durationDays: 219 });
    const old = record({
      t: new Date(2018, 4, 14, 8).getTime(), rawDate: '14/05/2018 08:00:00', durationDays: 200,
    });
    const [rebuilt] = reconstructClock([old, anchor]).filter((r) => r.reconstructed);
    expect(rebuilt).toBeDefined();
    expect(new Date(rebuilt!.t).getFullYear()).toBe(2026);
    expect(rebuilt!.rawDate).toContain('2018');
  });
  it('reconstruction : relevé du jour daté 2018, compteur supérieur à l’ancre (cas Alexis 14/12)', () => {
    const now = new Date(2026, 11, 14, 11, 16).getTime();
    const anchor = record({
      t: new Date(2026, 11, 13, 18, 13).getTime(),
      rawDate: '13/12/2026 18:13:00', durationDays: 219,
    });
    const today = record({
      t: new Date(2018, 5, 12, 8, 22, 6).getTime(),
      rawDate: '12/06/2018 08:22:06', durationDays: 220,
    });
    const rebuilt = reconstructClock([today, anchor], now).find((r) => r.reconstructed);
    expect(rebuilt).toBeDefined();
    const date = new Date(rebuilt!.t);
    expect([date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes()])
      .toEqual([2026, 11, 14, 8, 22]);
    expect(isEligible(rebuilt!, now)).toBe(true);
  });
  it('reconstruction bornée : écart trop grand, futur lointain, ancre absente', () => {
    const now = new Date(2026, 11, 14, 11, 16).getTime();
    const anchor = record({ t: new Date(2026, 11, 13, 18).getTime(), durationDays: 219 });
    const mk = (durationDays: number): VmiRecord => record({
      t: new Date(2018, 5, 12, 8).getTime(), rawDate: '12/06/2018 08:00:00', durationDays,
    });
    // Compteur 63 jours au-delà de l'ancre : hors borne, date brute gardée.
    expect(reconstructClock([mk(282), anchor], now)[0]!.reconstructed).toBe(false);
    // Compteur 119 jours avant l'ancre : hors borne aussi, pas d'extrapolation.
    expect(reconstructClock([mk(100), anchor], now)[0]!.reconstructed).toBe(false);
    // Dans la borne mais reconstruit au 24/12, futur lointain : refusé.
    expect(reconstructClock([mk(230), anchor], now)[0]!.reconstructed).toBe(false);
    // Sans ancre plausible : rien n'est reconstruit.
    expect(reconstructClock([mk(220)], now)[0]!.reconstructed).toBe(false);
  });
  it('lignes d’horloge fausse non reconstruites comptées, dernière date brute', () => {
    const now = new Date(2026, 11, 14, 11, 16).getTime();
    const anchor = record({ t: new Date(2026, 11, 13, 18).getTime(), durationDays: 219 });
    const excluded = record({
      t: new Date(2018, 5, 12, 11, 55, 6).getTime(),
      rawDate: '12/06/2018 11:55:06', durationDays: 282,
    });
    const older = record({
      t: new Date(2018, 5, 10, 8).getTime(), rawDate: '10/06/2018 08:00:00', durationDays: 280,
    });
    const result = reconstructClock([older, excluded, anchor], now);
    expect(falseClockExcluded(result, now)).toEqual({
      count: 2, lastRawDate: '12/06/2018 11:55:06',
      futureCount: 0, futureAdvanceMinutes: null,
    });
    expect(falseClockExcluded([anchor], now)).toEqual({
      count: 0, lastRawDate: null, futureCount: 0, futureAdvanceMinutes: null,
    });
  });
  it('heure reconstruite future non affichée comme présente (cas Alexis 14/12 12:59)', () => {
    // 11:32 réel, dernier relevé brut 12/06/2018 12:59 compteur 220 :
    // jour replacé au 14/12, mais l'heure brute est en avance de ~1 h 30.
    const now = new Date(2026, 11, 14, 11, 32).getTime();
    const anchor = record({
      t: new Date(2026, 11, 13, 18, 13).getTime(),
      rawDate: '13/12/2026 18:13:00', durationDays: 219,
    });
    const future = record({
      t: new Date(2018, 5, 12, 12, 59, 41).getTime(),
      rawDate: '12/06/2018 12:59:41', durationDays: 220,
    });
    const morning = record({
      t: new Date(2018, 5, 12, 8, 22, 6).getTime(),
      rawDate: '12/06/2018 08:22:06', durationDays: 220,
    });
    const result = reconstructClock([future, morning, anchor], now);
    const rebuiltFuture = result.find((r) => r.rawDate.includes('12:59'))!;
    expect(rebuiltFuture.reconstructed).toBe(true);
    expect(new Date(rebuiltFuture.t).getDate()).toBe(14);
    // Pas de mesure future affichée, mais comptée avec avance minimale.
    expect(isEligible(rebuiltFuture, now)).toBe(false);
    expect(falseClockExcluded(result, now)).toEqual({
      count: 0, lastRawDate: null, futureCount: 1, futureAdvanceMinutes: 88,
    });
    // Le relevé du matin reste visible, l'ancre plausible inchangée.
    expect(isEligible(result.find((r) => r.rawDate.includes('08:22'))!, now)).toBe(true);
    expect(result.find((r) => r.rawDate.startsWith('13/12'))!.t).toBe(anchor.t);
    // Quand l'heure réelle rattrape l'horodatage, il devient visible.
    expect(isEligible(rebuiltFuture, new Date(2026, 11, 14, 13, 0).getTime())).toBe(true);
  });
  it('ancrage par mode : ancre aberrante unique la plus récente neutralisée', () => {
    const now = new Date(2026, 11, 14, 11, 32).getTime();
    const refs = [
      record({ t: new Date(2026, 11, 11, 18).getTime(), rawDate: '11/12/2026 18:00:00', durationDays: 217 }),
      record({ t: new Date(2026, 11, 12, 18).getTime(), rawDate: '12/12/2026 18:00:00', durationDays: 218 }),
      record({ t: new Date(2026, 11, 13, 18).getTime(), rawDate: '13/12/2026 18:00:00', durationDays: 219 }),
      // Aberrante et la plus récente : l'ancien ancrage l'aurait suivie.
      record({ t: new Date(2026, 11, 13, 19).getTime(), rawDate: '13/12/2026 19:00:00', durationDays: 250 }),
    ];
    const today = record({
      t: new Date(2018, 5, 12, 8, 22).getTime(), rawDate: '12/06/2018 08:22:00', durationDays: 220,
    });
    const rebuilt = reconstructClock([today, ...refs], now).find((r) => r.reconstructed);
    expect(rebuilt).toBeDefined();
    const date = new Date(rebuilt!.t);
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2026, 11, 14]);
  });
  it('concordance faible : pas de reconstruction sauvage', () => {
    const now = new Date(2026, 11, 14, 11, 32).getTime();
    // Deux décalages d'époque à égalité, aucun mode majoritaire.
    const refs = [
      record({ t: new Date(2026, 11, 11, 18).getTime(), rawDate: '11/12/2026 18:00:00', durationDays: 217 }),
      record({ t: new Date(2026, 11, 12, 18).getTime(), rawDate: '12/12/2026 18:00:00', durationDays: 218 }),
      record({ t: new Date(2026, 11, 11, 19).getTime(), rawDate: '11/12/2026 19:00:00', durationDays: 207 }),
      record({ t: new Date(2026, 11, 12, 19).getTime(), rawDate: '12/12/2026 19:00:00', durationDays: 208 }),
    ];
    const bad = record({
      t: new Date(2018, 5, 12, 12).getTime(), rawDate: '12/06/2018 12:00:00', durationDays: 220,
    });
    const result = reconstructClock([bad, ...refs], now);
    expect(result.find((r) => r.rawDate.includes('2018'))!.reconstructed).toBe(false);
    // Conservée et comptée, jamais perdue ni masquée en silence.
    expect(falseClockExcluded(result, now).count).toBe(1);
  });
  it('remise à zéro du compteur : seuls les nouveaux repères ancrent', () => {
    const now = new Date(2026, 11, 20, 12).getTime();
    const refs = [
      record({ t: new Date(2026, 11, 10, 18).getTime(), rawDate: '10/12/2026 18:00:00', durationDays: 194 }),
      record({ t: new Date(2026, 11, 11, 18).getTime(), rawDate: '11/12/2026 18:00:00', durationDays: 195 }),
      record({ t: new Date(2026, 11, 12, 18).getTime(), rawDate: '12/12/2026 18:00:00', durationDays: 196 }),
      // Nouveau régime après remise à zéro, deux journées concordantes.
      record({ t: new Date(2026, 11, 18, 18).getTime(), rawDate: '18/12/2026 18:00:00', durationDays: 3 }),
      record({ t: new Date(2026, 11, 19, 18).getTime(), rawDate: '19/12/2026 18:00:00', durationDays: 4 }),
    ];
    const bad = record({
      t: new Date(2018, 5, 12, 12).getTime(), rawDate: '12/06/2018 12:00:00', durationDays: 3,
    });
    const rebuilt = reconstructClock([bad, ...refs], now).find((r) => r.reconstructed);
    expect(rebuilt).toBeDefined();
    const date = new Date(rebuilt!.t);
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2026, 11, 18]);
  });
  it('remise à zéro non confirmée : ancien décalage non réutilisé pour le nouveau compteur', () => {
    const now = new Date(2026, 11, 20, 12).getTime();
    const refs = [
      record({ t: new Date(2026, 11, 10, 18).getTime(), rawDate: '10/12/2026 18:00:00', durationDays: 194 }),
      record({ t: new Date(2026, 11, 11, 18).getTime(), rawDate: '11/12/2026 18:00:00', durationDays: 195 }),
      record({ t: new Date(2026, 11, 12, 18).getTime(), rawDate: '12/12/2026 18:00:00', durationDays: 196 }),
      // Une seule journée du nouveau régime : pas encore un ancrage fiable.
      record({ t: new Date(2026, 11, 18, 18).getTime(), rawDate: '18/12/2026 18:00:00', durationDays: 3 }),
    ];
    const bad = record({
      t: new Date(2018, 5, 12, 12).getTime(), rawDate: '12/06/2018 12:00:00', durationDays: 3,
    });
    const result = reconstructClock([bad, ...refs], now);
    expect(result.find((r) => r.rawDate.includes('2018'))!.reconstructed).toBe(false);
    expect(falseClockExcluded(result, now).count).toBe(1);
  });
  it('épisodes de dates fausses : décalage propre à chaque épisode', () => {
    const now = new Date(2026, 11, 14, 11, 32).getTime();
    const refs = [
      record({ t: new Date(2026, 11, 12, 18).getTime(), rawDate: '12/12/2026 18:00:00', durationDays: 218 }),
      record({ t: new Date(2026, 11, 13, 18).getTime(), rawDate: '13/12/2026 18:00:00', durationDays: 219 }),
    ];
    // Épisode 1 : horloge fausse « normale ». Épisode 2, séparé de plus
    // de 3 jours bruts : l'horloge fausse a en plus sauté de 10 jours,
    // son décalage propre doit le compenser.
    const ep1 = record({
      t: new Date(2018, 5, 10, 12).getTime(), rawDate: '10/06/2018 12:00:00', durationDays: 218,
    });
    const ep2 = record({
      t: new Date(2018, 5, 22, 12).getTime(), rawDate: '22/06/2018 12:00:00', durationDays: 220,
    });
    const result = reconstructClock([ep1, ep2, ...refs], now);
    const rebuilt1 = result.find((r) => r.rawDate.startsWith('10/06'))!;
    const rebuilt2 = result.find((r) => r.rawDate.startsWith('22/06'))!;
    expect(new Date(rebuilt1.t).getDate()).toBe(12);
    expect(new Date(rebuilt2.t).getDate()).toBe(14);
  });
  it('décalage durable différent dans un épisode : minorité non décalée d’un jour', () => {
    const now = new Date(2026, 11, 20, 12).getTime();
    const refs = [
      record({ t: new Date(2026, 11, 12, 18).getTime(), rawDate: '12/12/2026 18:00:00', durationDays: 218 }),
      record({ t: new Date(2026, 11, 13, 18).getTime(), rawDate: '13/12/2026 18:00:00', durationDays: 219 }),
    ];
    const majority = Array.from({ length: 6 }, (_, i) => record({
      t: new Date(2018, 5, 10 + i, 12).getTime(),
      rawDate: `${10 + i}/06/2018 12:00:00`, durationDays: 216 + i,
    }));
    const minority = Array.from({ length: 4 }, (_, i) => record({
      t: new Date(2018, 5, 16 + i, 12).getTime(),
      rawDate: `${16 + i}/06/2018 12:00:00`, durationDays: 221 + i,
    }));
    const result = reconstructClock([...majority, ...minority, ...refs], now);
    expect(new Date(result.find((r) => r.rawDate.startsWith('15/06'))!.t).getDate()).toBe(15);
    expect(new Date(result.find((r) => r.rawDate.startsWith('16/06'))!.t).getDate()).toBe(15);
    expect(new Date(result.find((r) => r.rawDate.startsWith('19/06'))!.t).getDate()).toBe(18);
  });
  it('doublons contradictoires exclus, identiques fusionnés', () => {
    const a = record({});
    const b = record({ salonTemp: null });
    const c = record({ salonTemp: 25 });
    const merged = mergeRecords([a, b]);
    expect(merged.records).toHaveLength(1);
    expect(merged.duplicates).toBe(1);
    const conflict = mergeRecords([a, c]);
    expect(conflict.records).toHaveLength(0);
    expect(conflict.conflicts).toBe(1);
  });
});

describe('qualité et analyses', () => {
  it('placeholder suspect compté et exclu des paires', () => {
    const placeholder = record({
      salonTemp: 20, salonHumidity: 50, probeTemp: 20, probeHumidity: 50,
      incomingTemp: 20, incomingHumidity: 50,
    });
    const { rows, quality } = prepareRows([placeholder]);
    expect(quality.placeholders).toBe(1);
    expect(rows[0]!.psychro.deltaHa).toBeNull();
  });
  it('couverture : placeholder retiré du numérateur, tous champs', () => {
    const base = new Date(2026, 11, 1, 0).getTime();
    const placeholder = record({
      t: base, salonTemp: 20, salonHumidity: 50, probeTemp: 20,
      probeHumidity: 50, incomingTemp: 20, incomingHumidity: 50,
    });
    const normal = record({ t: base + 3_600_000 });
    const { quality } = prepareRows([placeholder, normal]);
    expect(quality.placeholders).toBe(1);
    // 1 relevé exploitable sur 2 pour chaque champ couvert, débit et
    // régime compris (l'UI annonce « présent et non exclu,
    // placeholder/pic/implausible »).
    for (const field of ['salonTemp', 'salonHumidity', 'incomingTemp',
      'incomingHumidity', 'probeTemp', 'probeHumidity', 'airflow', 'rpm']) {
      expect(quality.coverage[field]).toBeCloseTo(0.5);
    }
  });
  it('période asséchante par interpolation, trou non extrapolé', () => {
    const base = new Date(2026, 11, 1, 0).getTime();
    const mk = (hours: number): VmiRecord => record({
      t: base + hours * 3_600_000, incomingHumidity: 60,
    });
    const { rows } = prepareRows([mk(0), mk(1), mk(2), mk(10)]);
    const period = analyzePeriods(rows);
    expect(period.dryingMs).toBeGreaterThan(0);
    expect(period.gapMs).toBeGreaterThan(0);
    expect(period.medianDeltaHa).not.toBeNull();
  });
  it('énergie ventilateur bornée, sans extrapolation', () => {
    expect(fanPowerW(10)).toBeNull();
    expect(fanPowerW(400)).toBeNull();
    expect(fanPowerW(100)).toBe(11);
    const base = new Date(2026, 11, 1, 0).getTime();
    const { rows } = prepareRows([
      record({ t: base, airflow: 100 }),
      record({ t: base + 3_600_000, airflow: 100 }),
    ]);
    const energy = estimateFanEnergy(rows);
    expect(energy.kwh).toBeCloseTo(0.011, 3);
  });
  it('médiane robuste', () => {
    expect(median([1, 100, 2])).toBe(2);
    expect(median([])).toBeNull();
  });
});

describe('import et rapports', () => {
  it('import CSV avec en-tête VMI+', () => {
    const header = 'Date;Event;Vol(m3);mode;Cons Res;Cons HydroR;Tcu;Cons TMax;TRMN (Deg);'
      + 'Caisson;Version Soft;Duree fonc (j);Saison;Etat Systeme;Panne;Kmoteur;Jmoteur;Kreseau;'
      + 'Jreseau;Pression Moteur;Etat filtre;Indice Encr (%);Vitesse;Debit;Cons Dp;Tachy (rpm);'
      + 'PWM (1/1000);Offset Press;% fonct;% fonct;Dcint;NA;NA;NA;Position Volet Reel;'
      + 'TConsBypass;Position Volet Voulue;Etat Algo;Type Bypass;Tempext;Temp;Hum rel (%);'
      + 'Hum abs (%);Temp;Hum rel (%);Hum abs (%)';
    const report = parseCsvText(`${header}\n${SAMPLE}\nligne-invalide`, 'export.csv');
    expect(report.headerFound).toBe(true);
    expect(report.imported).toBe(1);
    expect(report.invalid).toBe(1);
  });
  it('CSV analytique avec provenance', () => {
    const { rows } = prepareRows([record({})]);
    const csv = analyticCsv(rows);
    expect(csv).toContain('delta_hum_abs_g_m3');
    expect(csv).toContain('13/12/2026 08:00:00');
  });
  it('lecture sauvegarde Vmi2', () => {
    const restored = parseBackup(JSON.stringify({
      version: 3,
      history: [{ t: 1_700_000_000_000, st: 19, sh: 55, te: 5, he: 80, debit: 120 }],
    }));
    expect(restored.importedRecords).toHaveLength(1);
    expect(restored.importedRecords[0]!.salonTemp).toBe(19);
    expect(restored.origin).toContain('Vmi2');
  });
});

describe('audit 2026-12-13 : zones aveugles', () => {
  it('aller-retour sauvegarde v5 et sauvegarde corrompue rejetée', () => {
    const backup = makeBackup([record({})], ['13/12/2026 08:00:00;1'], 'Date;Event;');
    const restored = parseBackup(JSON.stringify(backup));
    expect(restored.importedRecords).toHaveLength(1);
    expect(restored.historyLines).toHaveLength(1);
    expect(restored.origin).toContain('v5');
    expect(() => parseBackup('{"schema":"autre"}')).toThrow(/non reconnue/);
    expect(() => parseBackup('pas du json')).toThrow();
  });
  it('budget XLSX : fichier non-ZIP rejeté avant SheetJS', () => {
    expect(() => assertXlsxBudget(new ArrayBuffer(10))).toThrow(/XLSX/);
  });
  it('diagnostic hebdomadaire et modes sur données vides et peuplées', () => {
    expect(weeklyDiagnostic([]).statement.length).toBeGreaterThan(0);
    const { rows } = prepareRows([record({}), record({ t: Date.UTC(2026, 11, 13, 9) })]);
    expect(summarizeByMode(rows)).toHaveLength(1);
    expect(summarizeByMode(rows)[0]!.count).toBe(2);
  });
});

describe('colonnes comprises le 14/12/2026 (lecture seule)', () => {
  it('TRMN, version, HA constructeur et att assistant parsés', () => {
    const r = recordFromLine(SAMPLE)!;
    expect(r.trmnC).toBeCloseTo(6.4);
    expect(r.softwareVersion).toBe('6.4.2');
    expect(r.probeManufacturerHa).toBeCloseTo(7.18);
    expect(r.incomingManufacturerHa).toBeCloseTo(7.13);
    expect(r.assistantAttenuation).toBe(49);
    expect(r.assistantAbsent).toBe(false);
  });
  it('att=255 : absence assistant établie, pas une atténuation', () => {
    const r = recordFromLine(SAMPLE.replace(/049;$/, '255;'))!;
    expect(r.assistantAbsent).toBe(true);
    expect(r.assistantAttenuation).toBeNull();
  });
});


describe('qualité et heures ambiguës (audits 17/12)', () => {
  it('pic isolé détecté à espacement BLE réel (~50 min), pas à 2 h', () => {
    const t0 = Date.UTC(2026, 11, 13, 8);
    const spaced = prepareRows([
      record({ t: t0, salonTemp: 20 }),
      record({ t: t0 + 50 * 60_000, salonTemp: 35 }),
      record({ t: t0 + 100 * 60_000, salonTemp: 20 }),
    ]);
    expect(spaced.quality.spikes).toBe(1);
    expect(spaced.rows[1]!.excludedFields).toContain('salonTemp');
    const far = prepareRows([
      record({ t: t0, salonTemp: 20 }),
      record({ t: t0 + 2 * 3_600_000, salonTemp: 35 }),
      record({ t: t0 + 4 * 3_600_000, salonTemp: 20 }),
    ]);
    expect(far.quality.spikes).toBe(0);
  });

  it('heure répétée DST importée : comptée et signalée', () => {
    const report = parseCsvText(
      'Date;Event;Vol(m3);mode;Debit\n25/10/2026 02:30:00;35;337;1;121\n',
      'dst.csv');
    const paris = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (paris === 'Europe/Paris') {
      expect(report.ambiguousDates).toBe(1);
      expect(report.records[0]!.ambiguousLocalTime).toBe(true);
      expect(report.warnings.join(' ')).toContain('ambiguë');
    }
  });
});
