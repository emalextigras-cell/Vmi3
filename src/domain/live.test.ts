import { describe, expect, it } from 'vitest';
import {
  BASELINE_RESET_MS, PENDING_WINDOW_MS, STALE_FLUX_MS,
  filterLiveField, formatAge, initialFieldState, isFluxStale,
  type FieldFilterState,
} from './live';

const T0 = 1_700_000_000_000;
const POLL = 12_000;

/** Enchaîne des candidats (un par poll) et rend décisions + valeurs affichées. */
function run(field: 'roomTemperature' | 'roomHumidity', values: number[], startAt = T0) {
  let state: FieldFilterState = initialFieldState();
  return values.map((value, i) => {
    const result = filterLiveField(field, state, value, startAt + i * POLL);
    state = result.state;
    return result;
  });
}

describe('filtre anti-saut live', () => {
  it('accepte la première valeur et les variations normales', () => {
    const results = run('roomTemperature', [20, 21, 19, 29]);
    expect(results.map((r) => r.decision)).toEqual(Array(4).fill('accepted'));
    expect(results.at(-1)?.value).toBe(29); // +10 °C pile = dans le seuil
  });

  it('écarte un saut isolé, conserve et signale la valeur brute', () => {
    const results = run('roomTemperature', [20, 38, 20]);
    expect(results[1]?.decision).toBe('rejected-jump');
    expect(results[1]?.value).toBe(20); // l'affichage ne montre pas le pic
    expect(results[1]?.rejected).toMatchObject({
      field: 'roomTemperature', rawValue: 38, acceptedValue: 20, reason: 'jump',
    });
    // Retour à la normale : accepté, attente de confirmation effacée.
    expect(results[2]?.decision).toBe('accepted');
    expect(results[2]?.state.pending).toBeNull();
  });

  it('accepte une variation durable confirmée par la trame suivante', () => {
    const results = run('roomTemperature', [20, 33, 34, 35]);
    expect(results.map((r) => r.decision)).toEqual([
      'accepted', 'rejected-jump', 'accepted', 'accepted',
    ]);
    expect(results.at(-1)?.value).toBe(35);
  });

  it('ne se laisse pas confirmer par un escalier de valeurs corrompues', () => {
    // +11 °C à chaque trame : chaque valeur est trop loin de la précédente
    // en attente (tolérance de confirmation 5 °C) pour la confirmer.
    const results = run('roomTemperature', [10, 21, 32, 43]);
    expect(results.map((r) => r.decision)).toEqual([
      'accepted', 'rejected-jump', 'rejected-jump', 'rejected-jump',
    ]);
    expect(results.at(-1)?.value).toBe(10);
  });

  it('accepte après stabilisation même si la confirmation tarde d’une trame', () => {
    // 20 -> 40 (écarté) -> 31 (saut vs 20, trop loin de 40 pour confirmer :
    // nouvel attente) -> 30 (cohérent avec 31 : accepté). Pas de blocage.
    const results = run('roomTemperature', [20, 40, 31, 30]);
    expect(results.map((r) => r.decision)).toEqual([
      'accepted', 'rejected-jump', 'rejected-jump', 'accepted',
    ]);
    expect(results.at(-1)?.value).toBe(30);
  });

  it('applique le seuil humidité de 30 points', () => {
    const results = run('roomHumidity', [45, 80, 82]);
    expect(results.map((r) => r.decision)).toEqual([
      'accepted', 'rejected-jump', 'accepted',
    ]);
    expect(results[1]?.rejected).toMatchObject({ rawValue: 80, unit: '%' });
  });

  it('n’accepte jamais une valeur hors plage plausible, même confirmée', () => {
    const results = run('roomTemperature', [20, 255, 255, 21]);
    expect(results.map((r) => r.decision)).toEqual([
      'accepted', 'rejected-out-of-range', 'rejected-out-of-range', 'accepted',
    ]);
    expect(results[1]?.rejected?.reason).toBe('out-of-range');
    expect(run('roomHumidity', [101])[0]?.value).toBeNull(); // rien à afficher
  });

  it('une valeur invalide rompt la confirmation en cours', () => {
    const results = run('roomTemperature', [20, 35, 255, 34, 33]);
    expect(results.map((r) => r.decision)).toEqual([
      'accepted', 'rejected-jump', 'rejected-out-of-range', 'rejected-jump', 'accepted',
    ]);
  });

  it('un saut après une longue pause devient la nouvelle base', () => {
    let state = filterLiveField('roomTemperature', initialFieldState(), 20, T0).state;
    const later = filterLiveField(
      'roomTemperature', state, 5, T0 + BASELINE_RESET_MS + 1,
    );
    expect(later.decision).toBe('accepted');
    expect(later.value).toBe(5);
    state = later.state;
    expect(state.pending).toBeNull();
  });

  it('une confirmation trop tardive ne confirme plus, mais relance l’attente', () => {
    const first = filterLiveField('roomTemperature', initialFieldState(), 20, T0);
    const jump = filterLiveField('roomTemperature', first.state, 35, T0 + POLL);
    expect(jump.decision).toBe('rejected-jump');
    const late = filterLiveField(
      'roomTemperature', jump.state, 34, T0 + POLL + PENDING_WINDOW_MS + 1,
    );
    expect(late.decision).toBe('rejected-jump'); // attente expirée
    const confirm = filterLiveField(
      'roomTemperature', late.state, 33, T0 + POLL + PENDING_WINDOW_MS + 1 + POLL,
    );
    expect(confirm.decision).toBe('accepted');
  });

  it('ne mute pas l’état d’entrée', () => {
    const state = initialFieldState();
    filterLiveField('roomTemperature', state, 20, T0);
    expect(state).toEqual(initialFieldState());
  });
});

describe('fraîcheur par flux', () => {
  it('formate l’âge', () => {
    expect(formatAge(undefined, T0)).toBe('non reçu');
    expect(formatAge(T0, T0)).toBe('il y a 0 s');
    expect(formatAge(T0 - 8_000, T0)).toBe('il y a 8 s');
    expect(formatAge(T0 - 59_900, T0)).toBe('il y a 59 s');
    expect(formatAge(T0 - 90_000, T0)).toBe('il y a 1 min');
    expect(formatAge(T0 - 3_660_000, T0)).toBe('il y a 1 h 1 min');
    expect(formatAge(T0 - 7_200_000, T0)).toBe('il y a 2 h');
    expect(formatAge(T0 + 5_000, T0)).toBe('il y a 0 s'); // horloge en avance
  });

  it('signale un flux figé seulement connecté, au-delà du seuil', () => {
    const at = T0 - STALE_FLUX_MS - 1;
    expect(isFluxStale(at, T0, { connected: true })).toBe(true);
    expect(isFluxStale(T0 - STALE_FLUX_MS, T0, { connected: true })).toBe(false);
    expect(isFluxStale(at, T0, { connected: false })).toBe(false);
    // Transfert d'historique : polling suspendu, l'âge est attendu.
    expect(isFluxStale(at, T0, { connected: true, suspended: true })).toBe(false);
  });

  it('signale un flux jamais reçu depuis la connexion', () => {
    expect(isFluxStale(undefined, T0, {
      connected: true, connectedAt: T0 - STALE_FLUX_MS - 1,
    })).toBe(true);
    expect(isFluxStale(undefined, T0, { connected: true, connectedAt: T0 })).toBe(false);
    expect(isFluxStale(undefined, T0, { connected: true })).toBe(false);
  });
});
