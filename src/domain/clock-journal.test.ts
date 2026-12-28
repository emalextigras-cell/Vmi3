import { describe, expect, it } from 'vitest';
import {
  appendClockJournal, CLOCK_JOURNAL_MAX, isClockJournalEntry,
  makeClockJournalEntry,
} from './clock-journal';

describe('journal du décalage d’horloge historique', () => {
  it('cas Alexis : reçu 11:25, date brute 12/06/2018 12:59 -> +94 min', () => {
    const receivedAt = new Date(2026, 11, 14, 11, 25, 3).getTime();
    const raw = new Date(2018, 5, 12, 12, 59, 41).getTime();
    const entry = makeClockJournalEntry(receivedAt, '12/06/2018 12:59:41', raw, 220);
    expect(entry.timeOfDayAdvanceMinutes).toBe(95);
    expect(entry.durationDays).toBe(220);
    expect(isClockJournalEntry(entry)).toBe(true);
  });

  it('écart ramené à ±12 h autour de minuit', () => {
    const receivedAt = new Date(2026, 11, 14, 23, 50).getTime();
    const raw = new Date(2018, 5, 12, 0, 20).getTime();
    expect(makeClockJournalEntry(receivedAt, 'x', raw, null)
      .timeOfDayAdvanceMinutes).toBe(30);
  });

  it('producteur : arrondi à -720 normalisé en +720, entrée valide', () => {
    // Écart brut -719 min 40 s : l'arrondi donnait -720, rejeté par le
    // validateur, donc un journal relu comme corrompu dès l'écriture.
    const receivedAt = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const raw = new Date(2018, 5, 12, 0, 0, 20).getTime();
    const entry = makeClockJournalEntry(receivedAt, 'x', raw, null);
    expect(entry.timeOfDayAdvanceMinutes).toBe(720);
    expect(isClockJournalEntry(entry)).toBe(true);
    const exact = makeClockJournalEntry(
      receivedAt, 'x', new Date(2018, 5, 12, 0, 0, 0).getTime(), null);
    expect(exact.timeOfDayAdvanceMinutes).toBe(720);
    expect(isClockJournalEntry(exact)).toBe(true);
  });

  it('producteur : toute heure du jour donne une entrée valide', () => {
    const receivedAt = new Date(2026, 11, 14, 12, 34, 56).getTime();
    for (let minutes = 0; minutes < 1440; minutes += 7) {
      const raw = new Date(2018, 5, 12, 0, minutes, 37).getTime();
      const entry = makeClockJournalEntry(receivedAt, 'x', raw, null);
      expect(isClockJournalEntry(entry)).toBe(true);
      expect(entry.timeOfDayAdvanceMinutes).toBeGreaterThan(-720);
      expect(entry.timeOfDayAdvanceMinutes).toBeLessThanOrEqual(720);
    }
  });

  it('producteur : compteur négatif ou non entier devient null', () => {
    const at = new Date(2026, 11, 14, 12, 0).getTime();
    for (const bad of [-1, -720, 1.5, Number.NaN]) {
      const entry = makeClockJournalEntry(at, 'x', at, bad);
      expect(entry.durationDays).toBeNull();
      expect(isClockJournalEntry(entry)).toBe(true);
    }
    expect(makeClockJournalEntry(at, 'x', at, 0).durationDays).toBe(0);
  });

  it('validateur : écart hors intervalle documenté refusé', () => {
    const entry = makeClockJournalEntry(1_000, 'x', 1_000, null);
    expect(isClockJournalEntry(
      { ...entry, timeOfDayAdvanceMinutes: 720 })).toBe(true);
    expect(isClockJournalEntry(
      { ...entry, timeOfDayAdvanceMinutes: -720 })).toBe(false);
    expect(isClockJournalEntry(
      { ...entry, timeOfDayAdvanceMinutes: 721 })).toBe(false);
    expect(isClockJournalEntry({ ...entry, durationDays: 0 })).toBe(true);
    expect(isClockJournalEntry({ ...entry, durationDays: null })).toBe(true);
    expect(isClockJournalEntry({ ...entry, durationDays: -1 })).toBe(false);
    expect(isClockJournalEntry({ ...entry, durationDays: 1.5 })).toBe(false);
    expect(isClockJournalEntry(
      { ...entry, timeOfDayAdvanceMinutes: 94.5 })).toBe(false);
  });

  it('série bornée aux entrées les plus récentes', () => {
    let entries = [] as ReturnType<typeof makeClockJournalEntry>[];
    for (let i = 0; i < CLOCK_JOURNAL_MAX + 5; i++) {
      entries = appendClockJournal(entries,
        makeClockJournalEntry(i * 1000, 'x', i * 1000, null));
    }
    expect(entries).toHaveLength(CLOCK_JOURNAL_MAX);
    expect(entries[0]!.receivedAt).toBe(5000);
  });
});
