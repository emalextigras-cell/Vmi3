import { describe, expect, it } from 'vitest';
import {
  buildDecisionJournal, buildDecisionJournalFromProgramme, confirmDecisionLine, confirmDecisionLineFromRecords, decisionJournalCsv, decisionJournalExportFiles,
  decisionJournalJson, isDecisionSlotLine, isoParis, markAbsentDecisionLine, mergeDecisionJournal, parseDecisionJournal,
  referenceLinesForAnalysis, resolveDecisionJournal, ruleFingerprintFor,
  type BuildDecisionJournalInput,
} from './decision-journal';
import { DEFAULT_THRESHOLDS, type DailyProgramme, type ProgrammeWindow } from './regulation';
import type { VmiRecord } from './records';

const start = new Date('2026-12-22T19:00:00+01:00').getTime();

function window(partial: Partial<ProgrammeWindow> = {}): ProgrammeWindow {
  return {
    start, end: start + 3 * 3_600_000, mode: 2,
    reason: 'raison', headline: 'Fenêtre mode 2 possible.',
    details: [], limit: false, expectedDeltaHa: 1.8,
    outdoorTempC: 9, outdoorRhPct: 80, nominalAirflow: 151,
    renewalPerHour: 0.45, salonTempC: 21, salonRhPct: 52,
    category: 'mode2', outdoorHaGm3: 6.5, salonHaGm3: 8.3,
    salonDecisionTempC: 20.4, salonProfileCountMin: 3,
    salonProfileHoursUsed: 3, hoursCount: 3,
    startConditions: 'conditions', ...partial,
  };
}

function input(partial: Partial<BuildDecisionJournalInput> = {}): BuildDecisionJournalInput {
  return {
    computedAtMs: start - 4 * 3_600_000,
    source: 'meteo', weatherSource: 'open-meteo',
    sourceReason: 'prévisions météo contiguës sur 24 h',
    salonProfile: [{ hour: 19, count: 3, tempC: 21, decisionTempC: 20.4, rhPct: 52, ha: 8.3 }],
    forecastFetchedAtMs: start - 4 * 3_600_000,
    thresholds: { ...DEFAULT_THRESHOLDS }, appVersion: '0.6.0', appBuild: 159,
    historyAgeMs: 3_600_000, salonProfileReadings: 120, seasonCode: 1,
    stock: { valueGm3: 9.4, percentile: 80, ageMs: 3_600_000, classe: 'haut' },
    blockers: [], windows: [window()], ...partial,
  };
}

describe('cœur journal décisions', () => {
  it('recalcul même programme dédupliqué, première annonce gardée', () => {
    const first = buildDecisionJournal(input());
    // Recalcul une minute plus tard, puis après redémarrage avec
    // météo récupérée à nouveau : même contenu annoncé.
    const again = buildDecisionJournal(input({
      computedAtMs: start - 4 * 3_600_000 + 60_000,
      forecastFetchedAtMs: start - 3 * 3_600_000,
      historyAgeMs: 3_660_000,
    }));
    expect(again.executions[0]!.executionId).toBe(first.executions[0]!.executionId);
    const merged = mergeDecisionJournal(first, again);
    expect(merged.executions).toHaveLength(1);
    expect(merged.lines).toHaveLength(1);
    expect(merged.executions[0]!.computedAtMs).toBe(start - 4 * 3_600_000);
    // Voisin sain : un créneau différent est une nouvelle annonce.
    const other = buildDecisionJournal(input({
      windows: [window({ mode: 1, category: 'besoin-faible' })],
    }));
    expect(other.executions[0]!.executionId).not.toBe(first.executions[0]!.executionId);
    expect(mergeDecisionJournal(first, other).lines).toHaveLength(2);
  });

  it('annonce de référence seulement à au moins 3 h du début', () => {
    expect(buildDecisionJournal(input()).lines[0]!.reference).toBe(true);
    expect(buildDecisionJournal(input({ computedAtMs: start - 3 * 3_600_000 }))
      .lines[0]!.reference).toBe(true);
    expect(buildDecisionJournal(input({ computedAtMs: start - 3 * 3_600_000 + 1 }))
      .lines[0]!.reference).toBe(false);
  });

  it('analyse références : dernière annonce de référence par créneau, lignes gardées', () => {
    const early = buildDecisionJournal(input({ computedAtMs: start - 5 * 3_600_000 }));
    const late = buildDecisionJournal(input({
      computedAtMs: start - 4 * 3_600_000,
      windows: [window({ mode: 1, category: 'besoin-faible' })],
    }));
    const merged = mergeDecisionJournal(early, late);
    expect(merged.lines.filter((l) => l.reference)).toHaveLength(2);
    const selected = referenceLinesForAnalysis(merged);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.mode).toBe(1);
    // Voisin sain : un autre créneau garde sa propre référence.
    const other = buildDecisionJournal(input({ windows: [window({ start: start + 3_600_000, end: start + 4 * 3_600_000 })] }));
    expect(referenceLinesForAnalysis(mergeDecisionJournal(merged, other))).toHaveLength(2);
  });

  it('empreinte règle : logique différente, empreinte différente à seuils égaux', () => {
    const a = ruleFingerprintFor({ ...DEFAULT_THRESHOLDS }, 'logique-a');
    expect(ruleFingerprintFor({ ...DEFAULT_THRESHOLDS }, 'logique-a')).toBe(a);
    expect(ruleFingerprintFor({ ...DEFAULT_THRESHOLDS }, 'logique-b')).not.toBe(a);
    expect(buildDecisionJournal(input()).executions[0]!.ruleFingerprint).toMatch(/^rule-/);
  });

  it('catégories franche, limite et mode1 conservées dans le journal', () => {
    const journal = buildDecisionJournal(input({
      windows: [
        window(),
        window({ start: start + 3_600_000, limit: true }),
        window({ start: start + 2 * 3_600_000, mode: 1, limit: true }),
      ],
    }));
    expect(journal.lines.map((l) => l.categorie)).toEqual(['franche', 'limite', 'mode1']);
    expect(journal.lines.every(isDecisionSlotLine)).toBe(true);
  });

  it('même exécution dédupliquée, confirmation conservée', () => {
    const first = buildDecisionJournal(input());
    const again = buildDecisionJournal(input());
    expect(again.executions[0]!.executionId).toBe(first.executions[0]!.executionId);
    const confirmed = confirmDecisionLine(first.lines[0]!, {
      confirmed: true, readingAtMs: start + 30 * 60_000, modeApplied: 2,
      p0TempC: 9.1, p1TempC: 9, preheatRatePct: 0,
    });
    const merged = mergeDecisionJournal(
      { executions: first.executions, lines: [confirmed] }, again,
    );
    expect(merged.executions).toHaveLength(1);
    expect(merged.lines).toHaveLength(1);
    expect(merged.lines[0]!.confirmed).toBe(true);
    expect(merged.lines[0]!.p1TempC).toBe(9);
  });

  it('confirmation hors ±30 min refusée sans inventer', () => {
    const line = buildDecisionJournal(input()).lines[0]!;
    const late = confirmDecisionLine(line, {
      confirmed: true, readingAtMs: start + 30 * 60_000 + 1, modeApplied: 2,
      p0TempC: null, p1TempC: null, preheatRatePct: null,
    });
    expect(late).toBe(line);
    expect(late.confirmed).toBeNull();
  });

  it('valeurs non finies deviennent null, créneaux invalides écartés', () => {
    const journal = buildDecisionJournal(input({
      windows: [
        window({ expectedDeltaHa: Number.NaN, outdoorTempC: Number.POSITIVE_INFINITY }),
        window({ start: Number.NaN }),
      ],
    }));
    expect(journal.lines).toHaveLength(1);
    expect(journal.lines[0]!.expectedDeltaHa).toBeNull();
    expect(journal.lines[0]!.outdoorTempC).toBeNull();
  });

  it('ISO Europe/Paris avec décalage explicite, été et hiver', () => {
    expect(isoParis(new Date('2026-12-22T19:00:00+01:00').getTime()))
      .toBe('2026-12-22T19:00:00+01:00');
    expect(isoParis(new Date('2027-07-22T19:00:00+02:00').getTime()))
      .toBe('2027-07-22T19:00:00+02:00');
  });

  it('confirmation historique : relevé le plus proche, P0 P1 préchauffage copiés', () => {
    const line = buildDecisionJournal(input()).lines[0]!;
    const base = {
      rawDate: '', reconstructed: false, event: null, mode: 2,
      consRes: null, consHydroR: null, consTmax: null, seasonCode: 1,
      systemStateCode: null, failureCode: null, speedCode: null,
      airflow: 151, rpm: null, pwm: null, volume: 337, durationDays: null,
      filterIndexPct: null, filterDays: null, consDp: null,
      bypassPosition: null, trmnC: null, probeManufacturerHa: null,
      incomingManufacturerHa: null, assistantAttenuation: null,
      assistantAbsent: false, softwareVersion: null, motorPressure: null,
      outdoorTemp: 9, probeHumidity: null, incomingHumidity: 80,
      salonTemp: 21, salonHumidity: 52, source: 'ble' as const,
    };
    const records: VmiRecord[] = [
      { ...base, t: start - 20 * 60_000, probeTemp: 8.8, incomingTemp: 8.7, preheatDutyPct: 0 },
      { ...base, t: start + 5 * 60_000, probeTemp: 9.2, incomingTemp: 9.1, preheatDutyPct: 12 },
      { ...base, t: start + 31 * 60_000, probeTemp: 30, incomingTemp: 30, preheatDutyPct: 99 },
    ];
    const confirmed = confirmDecisionLineFromRecords(line, records, true);
    expect(confirmed.confirmed).toBe(true);
    expect(confirmed.confirmationReadingAtMs).toBe(start + 5 * 60_000);
    expect(confirmed.modeApplied).toBe(2);
    expect(confirmed.p0TempC).toBe(9.2);
    expect(confirmed.p1TempC).toBe(9.1);
    expect(confirmed.preheatRatePct).toBe(12);
    expect(confirmDecisionLineFromRecords(line, [records[2]!], true)).toBe(line);
  });

  it('adaptateur programme : source historique sans heure météo inventée', () => {
    const programme: DailyProgramme = {
      windows: [window()], source: 'historique', blockers: ['nuit'],
      alerts: [], salonTempC: 21, salonRhPct: 52, salonProfileReadings: 120,
      salonProfile: [{ hour: 19, count: 3, tempC: 21, decisionTempC: 20.4, rhPct: 52, ha: 8.3 }],
      sourceReason: 'sans réseau', latestHistoryAgeMs: 3_600_000,
      recentBasisAvailable: true, historyAgeLabel: 'il y a 1 h',
    };
    const journal = buildDecisionJournalFromProgramme(programme, {
      computedAtMs: start - 4 * 3_600_000,
      forecastFetchedAtMs: start, thresholds: { ...DEFAULT_THRESHOLDS },
      appVersion: '0.6.0', appBuild: 159, seasonCode: 1,
      stock: { valueGm3: null, percentile: null, ageMs: null, classe: 'inconnu' },
    });
    expect(journal.executions[0]!.source).toBe('historique');
    expect(journal.executions[0]!.forecastFetchedAtMs).toBeNull();
    expect(journal.executions[0]!.blockers).toEqual(['nuit']);
    expect(journal.lines[0]!.reference).toBe(true);
  });

  it('relecture stockée : invalides écartées et comptées, rien inventé', () => {
    const journal = buildDecisionJournal(input());
    const parsed = parseDecisionJournal({
      executions: [...journal.executions, { schema: 99 }],
      lines: [...journal.lines, null, { schema: 1 }],
    });
    expect(parsed.journal.executions).toHaveLength(1);
    expect(parsed.journal.lines).toHaveLength(1);
    expect(parsed.discarded).toBe(3);
    expect(parseDecisionJournal('cassé')).toEqual({
      journal: { executions: [], lines: [] }, discarded: 0,
    });
  });

  it('exports JSON et CSV portent définitions et virgule décimale', () => {
    const journal = buildDecisionJournal(input());
    const json = JSON.parse(decisionJournalJson(journal)) as {
      definitions: { reference: string }; lines: unknown[];
    };
    expect(json.definitions.reference).toContain('3 h');
    expect(json.lines).toHaveLength(1);
    const csv = decisionJournalCsv(journal);
    expect(csv).toContain('categorie;reference');
    expect(csv).toContain('franche;oui;1,8');
    expect(csv).toContain('resultat');
    expect(csv).toContain('en_attente');
    const files = decisionJournalExportFiles(journal, start);
    expect(files.map((f) => f.name)).toEqual([
      'vmi-journal-decisions-2026-12-22.json',
      'vmi-journal-decisions-2026-12-22.csv',
    ]);
    const empty = decisionJournalExportFiles({ executions: [], lines: [] }, start);
    expect(empty[0]!.content).toContain('"lines": []');
    expect(empty[1]!.content.trim().split('\n')).toHaveLength(1);
  });

  it('champs non reconstructibles gelés, dénominateurs et pause', () => {
    const journal = buildDecisionJournal(input({
      windows: [window(), window({ start: start + 3_600_000, mode: 1, category: 'pause' })],
    }));
    const exec = journal.executions[0]!;
    expect(exec.weatherSource).toBe('open-meteo');
    expect(exec.sourceReason).toContain('contiguës');
    expect(exec.ruleFingerprint).toMatch(/^rule-/);
    expect(exec.salonProfile[0]!.decisionTempC).toBe(20.4);
    expect(exec.windowCount).toBe(2);
    expect(exec.referenceWindowCount).toBe(2);
    expect(exec.mode2WindowCount).toBe(1);
    expect(journal.lines[0]!.outdoorHaGm3).toBe(6.5);
    expect(journal.lines[0]!.salonHaGm3).toBe(8.3);
    expect(journal.lines[0]!.salonProfileCountMin).toBe(3);
    expect(journal.lines[1]!.pause).toBe(true);
    expect(journal.lines[1]!.blockerCategories).toEqual(['pause']);
    expect(journal.lines[1]!.outcome).toBe('en_attente');
  });

  it('absent seulement après ±30 min, borne exacte encore en attente', () => {
    const line = buildDecisionJournal(input()).lines[0]!;
    expect(markAbsentDecisionLine(line, start + 30 * 60_000)).toBe(line);
    const absent = markAbsentDecisionLine(line, start + 30 * 60_000 + 1);
    expect(absent.outcome).toBe('absent');
    expect(absent.confirmed).toBeNull();
    const confirmed = confirmDecisionLine(line, {
      confirmed: false, readingAtMs: start, measurementId: 'm1',
      modeApplied: 1, p0TempC: null, p1TempC: null, preheatRatePct: null,
    });
    expect(confirmed.outcome).toBe('non_confirme');
    const merged = mergeDecisionJournal(
      { executions: [], lines: [absent] },
      { executions: [], lines: [confirmed] },
    );
    expect(merged.lines[0]!.outcome).toBe('non_confirme');
    const mergedBack = mergeDecisionJournal(merged, { executions: [], lines: [line] });
    expect(mergedBack.lines[0]!.outcome).toBe('non_confirme');
  });

  it('résolution a posteriori : fenêtre fermée, relevé complet, absent réparable', () => {
    const journal = buildDecisionJournal(input({
      windows: [window(), window({ start: start + 3_600_000, mode: 1, category: 'besoin-faible' })],
    }));
    const base = {
      rawDate: '', reconstructed: false, event: null, mode: 1,
      consRes: null, consHydroR: null, consTmax: null, seasonCode: 1,
      systemStateCode: null, failureCode: null, speedCode: null,
      airflow: 121, rpm: null, pwm: null, volume: 337, durationDays: null,
      filterIndexPct: null, filterDays: null, consDp: null,
      bypassPosition: null, trmnC: null, probeManufacturerHa: null,
      incomingManufacturerHa: null, assistantAttenuation: null,
      assistantAbsent: false, softwareVersion: null, motorPressure: null,
      outdoorTemp: 9, probeTemp: 9.2, probeHumidity: null,
      incomingTemp: 9.1, incomingHumidity: 80,
      salonTemp: 21, salonHumidity: 52, source: 'ble' as const,
      preheatDutyPct: 0,
    };
    const good: VmiRecord = { ...base, t: start + 25 * 60_000 };
    const incomplete: VmiRecord = { ...base, t: start + 60_000, salonTemp: null };
    // Cas fautif : fenêtre encore ouverte, rien résolu même avec relevé.
    expect(resolveDecisionJournal(journal, [good], start + 30 * 60_000)).toBe(journal);
    // Voisin sain : fenêtre fermée, le relevé complet à +25 min est
    // retenu malgré un incomplet plus proche ; conditions remplies,
    // ligne mode 2 confirmée, ligne mode 1 (début +1 h, même relevé
    // à -35 min hors fenêtre) absente sans relevé complet.
    const resolved = resolveDecisionJournal(
      journal, [incomplete, good], start + 2 * 3_600_000);
    expect(resolved.lines[0]!.outcome).toBe('confirme');
    expect(resolved.lines[0]!.confirmationReadingAtMs).toBe(start + 25 * 60_000);
    expect(resolved.lines[1]!.outcome).toBe('absent');
    // Absent réparable : l'historique téléchargé plus tard apporte
    // un relevé froid pour la ligne mode 1, conditions non remplies,
    // donc confirmée ; la ligne déjà confirmée ne bouge pas.
    const cold: VmiRecord = {
      ...base, t: start + 65 * 60_000, salonTemp: 12, salonHumidity: 67,
      incomingTemp: 8, incomingHumidity: 99,
    };
    const repaired = resolveDecisionJournal(
      resolved, [good, cold], start + 3 * 3_600_000);
    expect(repaired.lines[0]!.outcome).toBe('confirme');
    expect(repaired.lines[1]!.outcome).toBe('confirme');
    expect(repaired.lines[1]!.confirmed).toBe(true);
    // Idempotent : re-résoudre ne change plus rien.
    expect(resolveDecisionJournal(repaired, [good, cold], start + 4 * 3_600_000))
      .toBe(repaired);
    // Sans aucun relevé : absent, jamais non_confirme inventé.
    const empty = resolveDecisionJournal(journal, [], start + 2 * 3_600_000);
    expect(empty.lines.every((l) => l.outcome === 'absent')).toBe(true);
    expect(empty.lines.every((l) => l.confirmed === null)).toBe(true);
  });
});

describe('P1 motifs distincts au journal, schéma v2 inchangé', () => {
  it('indetermine et base-ancienne passent par category/blockerCategories', () => {
    for (const category of ['indetermine', 'base-ancienne']) {
      const journal = buildDecisionJournal(input({
        windows: [window({ mode: 1, category, headline: 'Rester en mode 1.' })],
      }));
      const line = journal.lines[0]!;
      expect(line.schema).toBe(2);
      expect(line.category).toBe(category);
      expect(line.blockerCategories).toEqual([category]);
      expect(line.categorie).toBe('mode1');
      // Relecture du schéma gelé : la ligne reste valide telle quelle.
      expect(isDecisionSlotLine(JSON.parse(JSON.stringify(line)))).toBe(true);
      expect(decisionJournalCsv(journal)).toContain(category);
    }
  });
});
