import { describe, expect, it } from 'vitest';
import { prepareRows } from './quality';
import type { VmiRecord } from './records';
import {
  HISTORY_SEASON_MAX_AGE_MS, isHistoryFresh, recentSeasonCode,
} from './history-age';
import { deriveMode2State } from './mode2-rule';

const H = 3_600_000;
const now = new Date(2026, 11, 20, 20).getTime();
const record = (partial: Partial<VmiRecord>): VmiRecord => ({
  t: now, rawDate: '', reconstructed: false, event: 0, mode: 1,
  consRes: 4, consHydroR: 0, consTmax: 25, seasonCode: 1,
  systemStateCode: 4, failureCode: 0, speedCode: 3, airflow: 121,
  rpm: 1500, pwm: 400, volume: 337, durationDays: 220,
  filterIndexPct: 90, motorPressure: 11, filterDays: 212, consDp: null,
  preheatDutyPct: null, bypassPosition: null, trmnC: null,
  probeManufacturerHa: null, incomingManufacturerHa: null,
  assistantAttenuation: null, assistantAbsent: false, softwareVersion: null,
  outdoorTemp: 8, probeTemp: 8, probeHumidity: 90, incomingTemp: 8,
  incomingHumidity: 90, salonTemp: 21, salonHumidity: 52,
  source: 'ble', ...partial,
});
const rows = (...records: VmiRecord[]) => prepareRows(records).rows;

describe('politique d’âge historique', () => {
  it('bornes fraîcheur inclusives, futur refusé', () => {
    expect(isHistoryFresh(now - H, now, H)).toBe(true);
    expect(isHistoryFresh(now - H - 1, now, H)).toBe(false);
    expect(isHistoryFresh(now + 1, now, H)).toBe(false);
  });

  it('saison récente seulement : 48 h inclus, au-delà inconnu', () => {
    expect(recentSeasonCode(rows(record({
      t: now - HISTORY_SEASON_MAX_AGE_MS, seasonCode: 2,
    })), now)).toBe(2);
    expect(recentSeasonCode(rows(record({
      t: now - HISTORY_SEASON_MAX_AGE_MS - 1, seasonCode: 2,
    })), now)).toBeNull();
  });

  it('deriveMode2State : fenêtre récente conservée, ancienne expirée', () => {
    expect(deriveMode2State(rows(
      record({ t: now - 2 * H, mode: 2 }),
      record({ t: now - H, mode: 2 }),
    ), now)).toEqual({ phase: 'mode2', since: now - 2 * H });
    // Dernier relevé mode 2 vieux de plus de 3 h : pas de fenêtre fictive.
    expect(deriveMode2State(rows(
      record({ t: now - 26 * H, mode: 2 }),
    ), now)).toEqual({ phase: 'mode1', since: now });
    // Bloc commencé il y a plus de fenêtre 4 h + pause 1 h.
    expect(deriveMode2State(rows(
      record({ t: now - 5 * H, mode: 2 }),
      record({ t: now - 2 * H, mode: 2 }),
    ), now)).toEqual({ phase: 'mode1', since: now });
  });

  it('deriveMode2State : pause récente seulement', () => {
    expect(deriveMode2State(rows(
      record({ t: now - 30 * 60_000, mode: 2 }),
      record({ t: now, mode: 1 }),
    ), now).phase).toBe('pause');
    expect(deriveMode2State(rows(
      record({ t: now - 2 * H, mode: 2 }),
      record({ t: now, mode: 1 }),
    ), now).phase).toBe('mode1');
  });
});
