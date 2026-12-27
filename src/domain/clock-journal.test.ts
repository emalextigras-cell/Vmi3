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
