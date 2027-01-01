import { describe, expect, it } from 'vitest';
import {
  conditionsEntreeInstantaneesRemplies, deltaHaThresholds,
  evaluateMode2, simulateMode2,
  type Mode2Conditions, type Mode2Config, type Mode2State,
} from './mode2-rule';
import { absoluteHumidity } from './psychrometry';

const H = 3_600_000;
const config: Mode2Config = {
  salonExitTempC: 19, outdoorExitTempC: 5, salonRhAlertPct: 65,
  incomingSaturationRhPct: 95, mode3DeltaHa: 2.5,
};
const at = (hour: number, minute = 0): number =>
  new Date(2026, 11, 14, hour, minute).getTime();

function cond(partial: Partial<Mode2Conditions>): Mode2Conditions {
  const salonTempC = partial.salonTempC ?? 22;
  const salonRhPct = partial.salonRhPct ?? 52;
  const incomingTempC = partial.incomingTempC ?? 9;
  const incomingRhPct = partial.incomingRhPct ?? 80;
  return {
    t: at(20), salonTempC, salonRhPct, incomingTempC, incomingRhPct,
    deltaHa: (absoluteHumidity(salonTempC, salonRhPct) ?? 0)
      - (absoluteHumidity(incomingTempC, incomingRhPct) ?? 0),
    seasonCode: 1, ...partial,
  };
}
const mode1: Mode2State = { phase: 'mode1', since: at(18) };

describe('règle mode 2 validée 15/12/2026', () => {
  it('seuils ΔHA proportionnels à |ΔT|, plancher bruit', () => {
    expect(deltaHaThresholds(20, 9)).toEqual({ entry: 1, exit: 0.5 });
    expect(deltaHaThresholds(22, 2).entry).toBeCloseTo(1.8);
    expect(deltaHaThresholds(22, 2).exit).toBeCloseTo(0.9);
    // Été : air entrant chaud, valeur absolue protège des apports.
    expect(deltaHaThresholds(24, 34).entry).toBeCloseTo(1);
    expect(deltaHaThresholds(24, 40).entry).toBeCloseTo(1.44);
  });

  it('valeurs non finies : inconnues, jamais favorables', () => {
    expect(deltaHaThresholds(Number.NaN, 9)).toEqual({ entry: null, exit: null });
    expect(deltaHaThresholds(22, Number.POSITIVE_INFINITY)).toEqual({ entry: null, exit: null });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const d = evaluateMode2(mode1, cond({ deltaHa: bad }), config);
      expect(d.action).toBe('rester-mode1');
      expect(d.reasons.join(' ')).toContain('inconnu');
      expect(conditionsEntreeInstantaneesRemplies(cond({ salonTempC: bad }), config)).toBe(false);
    }
    const inside: Mode2State = { phase: 'mode2', since: at(19) };
    const exit = evaluateMode2(inside, cond({ salonRhPct: Number.NaN }), config);
    expect(exit.action).toBe('sortir');
    const badConfig = evaluateMode2(mode1, cond({ deltaHa: 1.5 }), {
      ...config, salonExitTempC: Number.NaN, mode3DeltaHa: Number.POSITIVE_INFINITY,
    });
    expect(badConfig.action).toBe('entrer');
    expect(badConfig.mode).toBe(2);
    expect(evaluateMode2(mode1, cond({ t: Number.NaN }), config).action).toBe('rester-mode1');
  });

  it('simulation cas réels 14/12 : 18 h refusé, 20 h entrée malgré saturation, 22 h sortie nuit d’hiver', () => {
    const decisions = simulateMode2([
      cond({ t: at(18, 8), salonTempC: 18, salonRhPct: 57, incomingTempC: 10.2, incomingRhPct: 97 }),
      cond({ t: at(20, 4), salonTempC: 22.3, salonRhPct: 52, incomingTempC: 9.5, incomingRhPct: 100 }),
      cond({ t: at(21, 4), salonTempC: 23, salonRhPct: 50, incomingTempC: 9, incomingRhPct: 100 }),
      cond({ t: at(22, 4), salonTempC: 23, salonRhPct: 50, incomingTempC: 9, incomingRhPct: 100 }),
    ], config, mode1);
    expect(decisions[0]!.action).toBe('rester-mode1');
    expect(decisions[0]!.warnings.join(' ')).toContain('saturé');
    // Entrant 100 % HR : avertissement, pas blocage (ΔHA +1,15 ≥ +1,15).
    expect(decisions[1]!.action).toBe('entrer');
    expect(decisions[1]!.mode).toBe(2);
    expect(decisions[1]!.warnings.join(' ')).toContain('avertissement');
    expect(decisions[2]!.action).toBe('rester-mode2');
    expect(decisions[3]!.action).toBe('sortir');
    expect(decisions[3]!.reasons.join(' ')).toContain('nuit');
    expect(decisions[3]!.nextState.phase).toBe('pause');
  });

  it('15/12 matin : ΔHA +1,06 sous le seuil proportionnel +1,17, pas encore', () => {
    const d = evaluateMode2(mode1, cond({
      t: new Date(2026, 11, 15, 9, 26).getTime(),
      salonTempC: 21, salonRhPct: 51, incomingTempC: 8, incomingRhPct: 100,
    }), config);
    expect(d.action).toBe('rester-mode1');
    expect(d.entryDeltaHa).toBeCloseTo(1.17);
    expect(d.reasons.join(' ')).toContain('seuil d’entrée');
  });

  it('écart juste sous le seuil : 3 décimales, pas « +1,00 sous +1,00 »', () => {
    // Cas vu le 16/12 dans le programme : ΔHA 0,996 pour un seuil
    // de 1,00 s'affichait « +1,00, sous le seuil de +1,00 ».
    const d = evaluateMode2(mode1, cond({
      salonTempC: 20, salonRhPct: 55, incomingTempC: 10,
      incomingRhPct: 70, deltaHa: 0.996,
    }), config);
    expect(d.action).toBe('rester-mode1');
    expect(d.reasons.join(' ')).toContain('+0,996 g/m³, sous le seuil d’entrée de +1,000');
  });

  it('borne HR 50 % : 49,5 prévu bloque et s’affiche 49,5, 50,0 entre', () => {
    // Médiane de profil horaire en ,5 : l’arrondi à l’entier affichait
    // « salon à 50 % HR, entrée à partir de 50 % » (15/12, 19 h-22 h).
    const below = evaluateMode2(mode1, cond({
      salonTempC: 20, salonRhPct: 49.5, incomingTempC: 10, incomingRhPct: 70,
    }), config);
    expect(below.action).toBe('rester-mode1');
    expect(below.reasons.join(' ')).toContain('salon à 49,5 % HR');
    const at50 = evaluateMode2(mode1, cond({
      salonTempC: 20, salonRhPct: 50, incomingTempC: 10, incomingRhPct: 70,
    }), config);
    expect(at50.action).toBe('entrer');
  });

  it('hystérésis besoin 50/45 et températures entrée/sortie', () => {
    // HR 48 % : pas d'entrée (besoin), mais pas de sortie si déjà dedans.
    expect(evaluateMode2(mode1, cond({ salonRhPct: 48 }), config).action)
      .toBe('rester-mode1');
    const inside: Mode2State = { phase: 'mode2', since: at(19) };
    expect(evaluateMode2(inside, cond({ salonRhPct: 48 }), config).action)
      .toBe('rester-mode2');
    expect(evaluateMode2(inside, cond({ salonRhPct: 45 }), config).action)
      .toBe('sortir');
    // Salon 19,2 °C : pas d'entrée (19,5), pas de sortie (19).
    expect(evaluateMode2(mode1, cond({ salonTempC: 19.2, salonRhPct: 60 }), config).action)
      .toBe('rester-mode1');
    expect(evaluateMode2(inside, cond({ salonTempC: 19.2, salonRhPct: 60 }), config).action)
      .toBe('rester-mode2');
    // Extérieur 5,5 °C : pas d'entrée (6), pas de sortie (5).
    expect(evaluateMode2(mode1, cond({ incomingTempC: 5.5, incomingRhPct: 60 }), config).action)
      .toBe('rester-mode1');
    expect(evaluateMode2(inside, cond({ incomingTempC: 5.5, incomingRhPct: 60 }), config).action)
      .toBe('rester-mode2');
    expect(evaluateMode2(inside, cond({ incomingTempC: 4.9, incomingRhPct: 60 }), config).action)
      .toBe('sortir');
  });

  it('données inconnues en fenêtre : sortie, jamais favorable', () => {
    const inside: Mode2State = { phase: 'mode2', since: at(19) };
    const d = evaluateMode2(inside, cond({ deltaHa: null }), config);
    expect(d.action).toBe('sortir');
    expect(d.reasons.join(' ')).toContain('inconnues');
  });
  it('durée min 1 h anti-oscillation ΔHA seulement, confort immédiat', () => {
    const justStarted: Mode2State = { phase: 'mode2', since: at(20) };
    const weak = cond({ t: at(20, 30), deltaHa: 0.2 });
    const held = evaluateMode2(justStarted, weak, config);
    expect(held.action).toBe('rester-mode2');
    expect(held.reasons.join(' ')).toContain('bruit des capteurs');
    // Après 1 h, même écart faible : sortie.
    expect(evaluateMode2(justStarted, cond({ t: at(21, 1), deltaHa: 0.2 }), config).action)
      .toBe('sortir');
    // Confort avant 1 h : salon froid, sortie immédiate.
    expect(evaluateMode2(justStarted,
      cond({ t: at(20, 30), salonTempC: 18.5, salonRhPct: 60 }), config).action)
      .toBe('sortir');
  });

  it('fenêtre 4 h, pause 1 h, reprise seulement après re-vérification', () => {
    const samples = [18, 19, 20, 21, 22].map((hour) =>
      cond({ t: at(hour), salonTempC: 22, salonRhPct: 55, incomingTempC: 10, incomingRhPct: 70 }));
    // 18 h entrée, 22 h fenêtre écoulée (et nuit) : sortie + pause.
    const decisions = simulateMode2(samples, config, mode1);
    expect(decisions.map((d) => d.action)).toEqual([
      'entrer', 'rester-mode2', 'rester-mode2', 'rester-mode2', 'sortir',
    ]);
    const pause = decisions[4]!.nextState;
    const during = evaluateMode2(pause,
      cond({ t: at(22, 30), salonRhPct: 55 }), config);
    expect(during.action).toBe('pause');
    // Pause écoulée le lendemain matin, conditions réunies : reprise.
    const next = evaluateMode2(pause, cond({
      t: new Date(2026, 11, 15, 10).getTime(), salonRhPct: 55,
      incomingTempC: 10, incomingRhPct: 70,
    }), config);
    expect(next.action).toBe('entrer');
    void H;
  });

  it('HR salon > 65 % : alerte affichée, pas blocage si écart favorable', () => {
    const d = evaluateMode2(mode1, cond({
      salonTempC: 22, salonRhPct: 70, incomingTempC: 10, incomingRhPct: 60,
    }), config);
    expect(d.action).toBe('entrer');
    expect(d.warnings.join(' ')).toContain('alerte humidité haute');
  });

  it('octobre humide et froid : jamais d’entrée, alerte seule', () => {
    const d = evaluateMode2(mode1, cond({
      t: new Date(2026, 9, 23, 18).getTime(),
      salonTempC: 14.9, salonRhPct: 68, incomingTempC: 12, incomingRhPct: 95,
    }), config);
    expect(d.action).toBe('rester-mode1');
    expect(d.warnings.join(' ')).toContain('alerte humidité haute');
  });

  it('nuit : bloquante seulement hiver ou extérieur trop froid', () => {
    const night = (seasonCode: number | null, incomingTempC = 12) =>
      evaluateMode2(mode1, cond({
        t: at(23), seasonCode, salonTempC: 21, salonRhPct: 52,
        incomingTempC, incomingRhPct: 70,
      }), config);
    // Hiver Saison 1, même douce : nuit bloquante.
    const winter = night(1);
    expect(winter.action).toBe('rester-mode1');
    expect(winter.category).toBe('nuit');
    expect(winter.reasons.join(' ')).toContain('nuit d’hiver');
    // Intersaison douce : fenêtre nocturne bornée possible, étiquetée.
    const mid = night(2);
    expect(mid.action).toBe('entrer');
    expect(mid.reasons.join(' ')).toContain('nuit d’intersaison (non validée)');
    expect(mid.reasons.join(' ')).toContain('bornée à 4 h');
    // Été doux : possible aussi, étiqueté non validé.
    const summer = night(0);
    expect(summer.action).toBe('entrer');
    expect(summer.reasons.join(' ')).toContain('nuit d’été (non validée)');
    // Intersaison mais extérieur trop froid : nuit bloquante, raison unique.
    const cold = night(2, 4);
    expect(cold.action).toBe('rester-mode1');
    expect(cold.category).toBe('nuit');
    expect(cold.reasons.join(' ')).toContain('trop froide');
    expect(cold.reasons.filter((r) => r.includes('extérieur'))).toHaveLength(1);
    // Saison inconnue : prudence, on ne suppose pas l'intersaison.
    const unknown = night(null);
    expect(unknown.action).toBe('rester-mode1');
    expect(unknown.reasons.join(' ')).toContain('saison VMI inconnue');
    // Garde-fous ΔHA/salon toujours actifs la nuit hors hiver.
    expect(evaluateMode2(mode1, cond({
      t: at(23), seasonCode: 2, salonTempC: 21, salonRhPct: 52,
      incomingTempC: 14, incomingRhPct: 95, deltaHa: 0.2,
    }), config).action).toBe('rester-mode1');
  });

  it('sortie nuit : hiver immédiat, intersaison douce non, froid oui', () => {
    const inside: Mode2State = { phase: 'mode2', since: at(21) };
    const atNight = (seasonCode: number | null, incomingTempC = 12) =>
      evaluateMode2(inside, cond({
        t: at(23), seasonCode, salonTempC: 21, salonRhPct: 52,
        incomingTempC, incomingRhPct: 70,
      }), config);
    expect(atNight(1).action).toBe('sortir');
    expect(atNight(1).reasons.join(' ')).toContain('nuit d’hiver');
    expect(atNight(2).action).toBe('rester-mode2');
    expect(atNight(0).action).toBe('rester-mode2');
    const cold = atNight(2, 4);
    expect(cold.action).toBe('sortir');
    expect(cold.reasons.join(' ')).toContain('nuit trop froide');
  });
});

describe('étape 3 — bornes et cas tordus, raisons vérifiées', () => {
  it('bornes nuit hiver 21 h 59, 22 h 00, 5 h 59, 6 h 00', () => {
    expect(evaluateMode2(mode1, cond({ t: at(21, 59) }), config).action).toBe('entrer');
    const night = evaluateMode2(mode1, cond({ t: at(22, 0) }), config);
    expect(night.action).toBe('rester-mode1');
    expect(night.reasons.join(' ')).toContain('nuit d’hiver');
    expect(evaluateMode2(mode1, cond({ t: at(5, 59) }), config).reasons.join(' ')).toContain('nuit');
    expect(evaluateMode2(mode1, cond({ t: at(6, 0) }), config).action).toBe('entrer');
  });
  it('pause 59, 60, 61 min et fenêtre max 3 h 59, 4 h 00', () => {
    const pause: Mode2State = { phase: 'pause', since: at(18) };
    expect(evaluateMode2(pause, cond({ t: at(18, 59) }), config).action).toBe('pause');
    expect(evaluateMode2(pause, cond({ t: at(19, 0) }), config).action).toBe('entrer');
    expect(evaluateMode2(pause, cond({ t: at(19, 1) }), config).action).toBe('entrer');
    const inside: Mode2State = { phase: 'mode2', since: at(16) };
    expect(evaluateMode2(inside, cond({ t: at(19, 59) }), config).action).toBe('rester-mode2');
    const max = evaluateMode2(inside, cond({ t: at(20, 0) }), config);
    expect(max.action).toBe('sortir');
    expect(max.reasons.join(' ')).toContain('4 h');
  });
  it('saison inconnue : nuit bloquée, jour non bloqué', () => {
    const night = evaluateMode2(mode1, cond({ t: at(23), seasonCode: null }), config);
    expect(night.action).toBe('rester-mode1');
    expect(night.reasons.join(' ')).toContain('saison VMI inconnue');
    expect(evaluateMode2(mode1, cond({ t: at(12), seasonCode: null }), config).action).toBe('entrer');
  });
  it('HR salon 66 % en mode 2 : alerte, pas de sortie sur ce seul critère', () => {
    const inside: Mode2State = { phase: 'mode2', since: at(19) };
    const d = evaluateMode2(inside, cond({ salonRhPct: 66 }), config);
    expect(d.action).toBe('rester-mode2');
    expect(d.warnings.join(' ')).toContain('alerte humidité haute');
  });
  it('extérieur 5,9, 6,0, 6,1 °C et capteur manquant', () => {
    expect(evaluateMode2(mode1, cond({ incomingTempC: 5.9, incomingRhPct: 60 }), config).reasons.join(' ')).toContain('extérieur');
    expect(evaluateMode2(mode1, cond({ incomingTempC: 6, incomingRhPct: 60 }), config).action).toBe('entrer');
    expect(evaluateMode2(mode1, cond({ incomingTempC: 6.1, incomingRhPct: 60 }), config).action).toBe('entrer');
    const missing = evaluateMode2(mode1, cond({ salonTempC: null, deltaHa: null }), config);
    expect(missing.action).toBe('rester-mode1');
    expect(missing.reasons.join(' ')).toContain('inconnue');
  });
});

describe('conditions instantanées graphique = blocages moteur, hors pause', () => {
  const base = (partial: Partial<Mode2Conditions> = {}): Mode2Conditions => cond({
    t: at(20), salonTempC: 22, salonRhPct: 52, incomingTempC: 9,
    incomingRhPct: 80, deltaHa: 2, seasonCode: 1, ...partial,
  });
  const coherent = (c: Mode2Conditions): boolean =>
    conditionsEntreeInstantaneesRemplies(c, config)
      === (evaluateMode2(mode1, c, config).action === 'entrer');

  it('bornes exactes salon, HR, entrant P1 et ΔHA réel : égalité entre', () => {
    const exactDelta = deltaHaThresholds(19.5, 6).entry!;
    const exact = base({
      salonTempC: 19.5, salonRhPct: 50, incomingTempC: 6,
      deltaHa: exactDelta,
    });
    expect(conditionsEntreeInstantaneesRemplies(exact, config)).toBe(true);
    expect(coherent(exact)).toBe(true);
    for (const c of [
      base({ salonTempC: 19.49, salonRhPct: 50, incomingTempC: 6, deltaHa: exactDelta }),
      base({ salonTempC: 19.5, salonRhPct: 49.99, incomingTempC: 6, deltaHa: exactDelta }),
      base({ salonTempC: 19.5, salonRhPct: 50, incomingTempC: 5.99, deltaHa: exactDelta }),
      base({ salonTempC: 19.5, salonRhPct: 50, incomingTempC: 6, deltaHa: exactDelta - 0.001 }),
    ]) {
      expect(conditionsEntreeInstantaneesRemplies(c, config)).toBe(false);
      expect(coherent(c)).toBe(true);
    }
  });

  it('au-dessus du plancher +1 mais sous le seuil réel : pas vert', () => {
    const c = base({ salonTempC: 22, incomingTempC: 2, deltaHa: 1.2 });
    expect(deltaHaThresholds(22, 2).entry).toBeCloseTo(1.8);
    expect(conditionsEntreeInstantaneesRemplies(c, config)).toBe(false);
    expect(coherent(c)).toBe(true);
  });

  it('bornes nuit et saison : 21 h 59, 22 h 00, 5 h 59, 6 h 00, froid', () => {
    const cases: [Mode2Conditions, boolean][] = [
      [base({ t: at(21, 59), seasonCode: 1 }), true],
      [base({ t: at(22, 0), seasonCode: 1 }), false],
      [base({ t: at(5, 59), seasonCode: 1 }), false],
      [base({ t: at(6, 0), seasonCode: 1 }), true],
      [base({ t: at(23), seasonCode: null }), false],
      [base({ t: at(23), seasonCode: 2, incomingTempC: 6 }), true],
      [base({ t: at(23), seasonCode: 2, incomingTempC: 5.99 }), false],
      [base({ t: at(23), seasonCode: 0, incomingTempC: 12 }), true],
    ];
    for (const [c, expected] of cases) {
      expect(conditionsEntreeInstantaneesRemplies(c, config)).toBe(expected);
      expect(coherent(c)).toBe(true);
    }
    const coldNight = evaluateMode2(
      mode1, base({ t: at(23), seasonCode: 2, incomingTempC: 5.99 }), config);
    expect(coldNight.category).toBe('nuit');
  });

  it('bornes exactes de sortie : HR 45, salon 19, entrant 5, ΔHA, 59/60 min', () => {
    const inside: Mode2State = { phase: 'mode2', since: at(19) };
    // HR 45 % pile : sortie (≤ 45). HR 45,01 : maintien.
    expect(evaluateMode2(inside, cond({ salonRhPct: 45 }), config).action).toBe('sortir');
    expect(evaluateMode2(inside, cond({ salonRhPct: 45.01, deltaHa: 2 }), config).action).toBe('rester-mode2');
    // Salon 19 °C pile : maintien (sortie si < 19). 18,99 : sortie.
    expect(evaluateMode2(inside, cond({ salonTempC: 19, salonRhPct: 60, deltaHa: 2 }), config).action).toBe('rester-mode2');
    expect(evaluateMode2(inside, cond({ salonTempC: 18.99, salonRhPct: 60, deltaHa: 2 }), config).action).toBe('sortir');
    // Entrant 5 °C pile : maintien (sortie si < 5). 4,99 : sortie.
    expect(evaluateMode2(inside, cond({ incomingTempC: 5, deltaHa: 2 }), config).action).toBe('rester-mode2');
    expect(evaluateMode2(inside, cond({ incomingTempC: 4.99, deltaHa: 2 }), config).action).toBe('sortir');
    // ΔHA de sortie : seuil exact maintien, juste en dessous sortie après 1 h.
    const exitThreshold = deltaHaThresholds(22, 9).exit!;
    expect(evaluateMode2(inside, cond({ t: at(20, 30), deltaHa: exitThreshold }), config).action).toBe('rester-mode2');
    expect(evaluateMode2(inside, cond({ t: at(20, 30), deltaHa: exitThreshold - 0.001 }), config).action).toBe('sortir');
    // Heure minimale ΔHA : 59 min maintien, 60 min sortie.
    const started: Mode2State = { phase: 'mode2', since: at(20) };
    expect(evaluateMode2(started, cond({ t: at(20, 59), deltaHa: 0.2 }), config).action).toBe('rester-mode2');
    expect(evaluateMode2(started, cond({ t: at(21, 0), deltaHa: 0.2 }), config).action).toBe('sortir');
  });
});


describe('P1 indéterminé dans la règle', () => {
  it('état indéterminé : retour manuel conseillé, pause, motif distinct', () => {
    const d = evaluateMode2(
      { phase: 'indetermine', since: at(20) - 26 * H }, cond({}), config);
    expect(d.mode).toBe(1);
    expect(d.category).toBe('indetermine');
    expect(d.reasons.join(' ')).toContain('26 h');
    expect(d.reasons.join(' ')).toContain('reviens manuellement en mode 1');
    expect(d.nextState.phase).toBe('pause');
    // Pause d'1 h ensuite : pas de montée avant son terme, nouvelle
    // vérification complète à exactement 1 h (borne existante).
    const during = evaluateMode2(d.nextState, cond({ t: at(20, 30) }), config);
    expect(during.action).toBe('pause');
    expect(during.mode).toBe(1);
    expect(evaluateMode2(d.nextState, cond({ t: at(21) }), config).action)
      .toBe('entrer');
  });

  it('mode 2 en cours, donnée essentielle inconnue : indéterminé distinct', () => {
    const inside: Mode2State = { phase: 'mode2', since: at(19) };
    const d = evaluateMode2(inside, cond({ deltaHa: null }), config);
    expect(d.mode).toBe(1);
    expect(d.category).toBe('indetermine');
    expect(d.reasons.join(' ')).toContain('reviens manuellement en mode 1');
    expect(d.nextState.phase).toBe('pause');
    // Voisin sain : sortie de confort prouvée reste une sortie ordinaire.
    const comfort = evaluateMode2(inside, cond({ salonRhPct: 44 }), config);
    expect(comfort.category).toBe('sortie');
  });
});
