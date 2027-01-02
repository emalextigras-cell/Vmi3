/**
 * Règle mode 2 validée avec Alexis le 15/12/2026, conseil seulement.
 * État explicite (mode 1 / fenêtre mode 2 / pause) pour appliquer
 * hystérésis, durée minimale, fenêtre bornée et pause sans oscillation.
 * Aucune écriture VMI : Alexis change les modes à la main.
 *
 * Entrée : besoin HR salon ≥ 50 % (sortie 45 %), ΔHA ≥
 * max(1,0 ; 0,09 × |ΔT|), salon ≥ seuil réglable + 0,5 °C,
 * extérieur ≥ seuil réglable + 1 °C (6 °C par défaut), garde-fou froid
 * appliqué toutes saisons, pas seulement en hiver.
 * Nuit (22 h-6 h) bloquante seulement en hiver (Saison 1) ou si
 * l'extérieur est trop froid (sous le seuil) ; en été (Saison 0)
 * et en intersaison (Saison 2) douce, une fenêtre nocturne bornée
 * est possible sous les mêmes garde-fous ΔHA et salon (partie
 * nuit hors hiver non validée, données oct.-déc. seulement).
 * Saison inconnue : nuit bloquée par prudence, on ne suppose pas.
 * Saturation entrante et HR salon > 65 % : avertissement/alerte
 * affichés, jamais blocage silencieux (la fenêtre réelle du
 * 14/12 20 h-22 h, entrant 100 % HR et ΔHA +1,15, doit passer).
 * Sortie : ΔHA < max(0,5 ; 0,045 × |ΔT|) après 1 h minimum
 * (anti-oscillation sur le bruit seulement), ou immédiatement si
 * confort : HR ≤ 45 %, salon sous le seuil, extérieur sous le
 * seuil, nuit d'hiver (ou nuit trop froide hors hiver), ou
 * fenêtre de 4 h écoulée.
 * Après toute sortie : pause 1 h, puis nouvelle vérification
 * complète sur mesures fraîches avant reprise éventuelle.
 * Mode 3 conseillé seulement si ΔHA > 2,5 g/m³ par défaut, bénéfice
 * non validé au volume actuel, étiqueté comme tel.
 */
/**
 * Identifiant de la logique de règle, à changer à chaque modification
 * de logique même à seuils égaux : il entre dans l'empreinte journalisée.
 */
export const MODE2_RULE_LOGIC_ID =
  'mode2-logic-2027-01-02:garde-froid-toutes-saisons+sortie-deltaha-apres-1h+mode3-deltaha-2.5-non-valide';
import type { PreparedRow } from './quality';
import { HISTORY_STATE_MAX_AGE_MS, isHistoryFresh } from './history-age';
import {
  DELTA_HA_ENTREE_PAR_DEGRE, DELTA_HA_ENTREE_PLANCHER,
  DELTA_HA_SORTIE_PAR_DEGRE, DELTA_HA_SORTIE_PLANCHER,
  DUREE_MAX_MODE2_MS, DUREE_MIN_MODE2_MS, MARGE_ENTREE_EXT_C,
  MARGE_ENTREE_SALON_C, NUIT_DEBUT_H, NUIT_FIN_H, PAUSE_MODE2_MS,
  SEUIL_ENTREE_HR_SALON_PCT, SEUIL_SORTIE_HR_SALON_PCT,
} from './seuils';

export const MODE2_ENTRY_RH_PCT = SEUIL_ENTREE_HR_SALON_PCT;
export const MODE2_EXIT_RH_PCT = SEUIL_SORTIE_HR_SALON_PCT;
export const MODE2_MIN_MS = DUREE_MIN_MODE2_MS;
export const MODE2_MAX_MS = DUREE_MAX_MODE2_MS;
export const MODE2_PAUSE_MS = PAUSE_MODE2_MS;

export interface Mode2Config {
  /** Seuil salon de sortie, réglable (défaut 19 °C) ; entrée +0,5. */
  salonExitTempC: number;
  /** Seuil extérieur de sortie, réglable (défaut 5 °C) ; entrée +1. */
  outdoorExitTempC: number;
  /** Alerte HR salon haute (défaut 65 %), pas un blocage. */
  salonRhAlertPct: number;
  /** Avertissement saturation entrante dès cette HR (défaut 95 %). */
  incomingSaturationRhPct: number;
  /** Mode 3 seulement si ΔHA au-delà (g/m³) ; observé en mai à 200 m³, bénéfice actuel non validé. */
  mode3DeltaHa: number;
}

export interface Mode2Conditions {
  t: number;
  salonTempC: number | null;
  salonRhPct: number | null;
  incomingTempC: number | null;
  incomingRhPct: number | null;
  deltaHa: number | null;
  /**
   * Code Saison VMI : 0 été, 1 hiver, 2 intersaison (étiquettes
   * sourcées documentation publique, non confirmées firmware
   * 6.4.2) ; null = inconnu, nuit bloquée par prudence.
   */
  seasonCode: number | null;
}

export type Mode2Phase = 'mode1' | 'mode2' | 'pause' | 'indetermine';

export interface Mode2State {
  phase: Mode2Phase;
  /** Début de la phase courante (fenêtre ou pause). */
  since: number;
}

export interface Mode2Decision {
  phase: Mode2Phase;
  action: 'entrer' | 'rester-mode2' | 'sortir' | 'rester-mode1' | 'pause' | 'indetermine';
  /** Mode conseillé maintenant (3 = fenêtre mode 2 à écart très fort). */
  mode: 1 | 2 | 3;
  category: string;
  reasons: string[];
  warnings: string[];
  entryDeltaHa: number | null;
  exitDeltaHa: number | null;
  nextState: Mode2State;
}

export const isNightHour = (t: number): boolean => {
  const hour = new Date(t).getHours();
  return hour >= NUIT_DEBUT_H || hour < NUIT_FIN_H;
};

/** Valeur non finie = inconnue, jamais favorable par accident. */
const finiteOrNull = (v: number | null): number | null =>
  v !== null && Number.isFinite(v) ? v : null;
const finiteOr = (v: number, fallback: number): number =>
  Number.isFinite(v) ? v : fallback;

function sanitizeConditions(c: Mode2Conditions): Mode2Conditions {
  return {
    ...c,
    salonTempC: finiteOrNull(c.salonTempC),
    salonRhPct: finiteOrNull(c.salonRhPct),
    incomingTempC: finiteOrNull(c.incomingTempC),
    incomingRhPct: finiteOrNull(c.incomingRhPct),
    deltaHa: finiteOrNull(c.deltaHa),
    seasonCode: finiteOrNull(c.seasonCode),
  };
}

function sanitizeConfig(config: Mode2Config): Mode2Config {
  return {
    salonExitTempC: finiteOr(config.salonExitTempC, 19),
    outdoorExitTempC: finiteOr(config.outdoorExitTempC, 5),
    salonRhAlertPct: finiteOr(config.salonRhAlertPct, 65),
    incomingSaturationRhPct: finiteOr(config.incomingSaturationRhPct, 95),
    mode3DeltaHa: finiteOr(config.mode3DeltaHa, 2.5),
  };
}

/** Nuit hors hiver possible (été/intersaison), étiquetée non validée. */
export const isMildSeasonNight = (c: Mode2Conditions): boolean =>
  isNightHour(c.t) && (c.seasonCode === 0 || c.seasonCode === 2);

const nightLabel = (c: Mode2Conditions): string =>
  c.seasonCode === 0
    ? 'nuit d’été (non validée) : '
    : c.seasonCode === 2
      ? 'nuit d’intersaison (non validée) : ' : '';

const fmtFr = (v: number, digits = 1): string =>
  v.toFixed(digits).replace('.', ',');
/** HR prévue (médiane de profil, souvent en ,5) : garder la décimale
 * pour ne pas afficher « 50 % » arrondi alors que la valeur réelle
 * est sous le seuil d'entrée de 50 % (bug vu le 15/12, fenêtre
 * 19 h-22 h : « salon à 50 % HR, entrée à partir de 50 % »). */
const fmtRh = (v: number): string =>
  fmtFr(v, Number.isInteger(v) ? 0 : 2).replace(/0$/, '');
const signed = (v: number, digits = 2): string =>
  `${v >= 0 ? '+' : ''}${fmtFr(v, digits)}`;
/** Écart juste sous son seuil : à 2 décimales les deux s'affichaient
 * égaux (« +1,00 sous le seuil de +1,00 », vu le 16/12). Dans ce
 * cas seulement, afficher 3 décimales pour les deux valeurs ; le
 * diagnostic, lui, ne change pas. */
const signedPair = (value: number, threshold: number): [string, string] => {
  const digits = signed(value) === signed(threshold) && value !== threshold ? 3 : 2;
  return [signed(value, digits), signed(threshold, digits)];
};

/** Seuils ΔHA proportionnels à |ΔT| (valeur absolue : protège aussi
 * contre les apports de chaleur d'un air entrant chaud en été). */
export function deltaHaThresholds(
  salonTempC: number | null, incomingTempC: number | null,
): { entry: number | null; exit: number | null } {
  const salon = finiteOrNull(salonTempC);
  const incoming = finiteOrNull(incomingTempC);
  if (salon === null || incoming === null) {
    return { entry: null, exit: null };
  }
  const absDeltaT = Math.abs(salon - incoming);
  return {
    entry: Math.max(DELTA_HA_ENTREE_PLANCHER, DELTA_HA_ENTREE_PAR_DEGRE * absDeltaT),
    exit: Math.max(DELTA_HA_SORTIE_PLANCHER, DELTA_HA_SORTIE_PAR_DEGRE * absDeltaT),
  };
}

function warningsFor(raw: Mode2Conditions, rawConfig: Mode2Config): string[] {
  const c = sanitizeConditions(raw);
  const config = sanitizeConfig(rawConfig);
  const warnings: string[] = [];
  if (c.salonRhPct !== null && c.salonRhPct > config.salonRhAlertPct) {
    warnings.push(
      `alerte humidité haute : salon à ${fmtFr(c.salonRhPct, 0)} % HR `
      + `(au-dessus de ${fmtFr(config.salonRhAlertPct, 0)} %) : vérifier `
      + 'chauffe et sources d’humidité ; ce n’est pas un blocage si '
      + 'le salon est chaud et l’écart franchement favorable');
  }
  if (c.incomingRhPct !== null
    && c.incomingRhPct >= config.incomingSaturationRhPct) {
    warnings.push(
      `air entrant saturé (${fmtFr(c.incomingRhPct, 0)} % HR) : `
      + 'avertissement, sonde moins fiable près de la saturation ; '
      + 'c’est l’écart d’humidité absolue qui tranche, pas un blocage');
  }
  return warnings;
}

function entryBlockers(raw: Mode2Conditions, rawConfig: Mode2Config): { category: string; text: string }[] {
  const c = sanitizeConditions(raw);
  const config = sanitizeConfig(rawConfig);
  const blockers: { category: string; text: string }[] = [];
  const add = (category: string, text: string): void => { blockers.push({ category, text }); };
  if (!Number.isFinite(c.t)) add('inconnu', 'heure de la mesure inconnue');
  const { entry } = deltaHaThresholds(c.salonTempC, c.incomingTempC);
  const outdoorEntry = config.outdoorExitTempC + MARGE_ENTREE_EXT_C;
  // Nuit bloquante seulement en hiver (Saison 1), saison inconnue
  // (prudence), ou extérieur trop froid sous le seuil d'entrée.
  // Été/intersaison douce : fenêtre nocturne possible, mêmes
  // garde-fous ΔHA, salon, besoin et fenêtre bornée 4 h.
  const coldNight = isMildSeasonNight(c) && c.incomingTempC !== null
    && c.incomingTempC < outdoorEntry;
  if (isNightHour(c.t) && !isMildSeasonNight(c)) {
    add('nuit', c.seasonCode === 1
      ? 'nuit d’hiver (22 h-6 h, Saison 1) : pas de montée proposée'
      : 'nuit (22 h-6 h), saison VMI inconnue : pas de montée par prudence');
  } else if (coldNight) {
    add('nuit',
      `nuit (22 h-6 h) trop froide : extérieur à ${fmtFr(c.incomingTempC!)} °C, `
      + `sous le seuil de démarrage de ${fmtFr(outdoorEntry)} °C : pas de montée nocturne`);
  }
  if (c.salonRhPct === null) add('inconnu', 'humidité du salon inconnue');
  else if (c.salonRhPct < MODE2_ENTRY_RH_PCT) {
    add('besoin-faible',
      `pas assez d’humidité à évacuer : salon à ${fmtRh(c.salonRhPct)} % HR, `
      + `entrée à partir de ${MODE2_ENTRY_RH_PCT} % (sortie à ${MODE2_EXIT_RH_PCT} %)`);
  }
  const salonEntry = config.salonExitTempC + MARGE_ENTREE_SALON_C;
  if (c.salonTempC === null) add('inconnu', 'température du salon inconnue');
  else if (c.salonTempC < salonEntry) {
    add('salon-froid',
      `salon à ${fmtFr(c.salonTempC)} °C, sous le seuil de démarrage de `
      + `${fmtFr(salonEntry)} °C (sortie sous ${fmtFr(config.salonExitTempC)} °C) : `
      + 'attendre la chauffe');
  }
  // Garde-fou extérieur froid, toutes saisons : c'est lui qui rend
  // la nuit bloquante hors hiver quand il fait trop froid. En nuit
  // froide déjà dite ci-dessus, ne pas répéter la même raison.
  if (c.incomingTempC === null) add('inconnu', 'température extérieure inconnue');
  else if (c.incomingTempC < outdoorEntry && !coldNight) {
    add('froid-ext',
      `extérieur à ${fmtFr(c.incomingTempC)} °C, sous le seuil de démarrage `
      + `de ${fmtFr(outdoorEntry)} °C (sortie sous `
      + `${fmtFr(config.outdoorExitTempC)} °C) : monter refroidirait la maison`);
  }
  if (c.deltaHa === null || entry === null) {
    add('inconnu', 'écart d’humidité absolue inconnu');
  } else if (c.deltaHa < entry) {
    const [deltaTxt, entryTxt] = signedPair(c.deltaHa, entry);
    add('ecart-faible',
      `écart ΔHA ${deltaTxt} g/m³, sous le seuil d’entrée de `
      + `${entryTxt} g/m³ : monter le débit sécherait peu ou humidifierait`);
  }
  return blockers;
}

/**
 * Conditions instantanées d'entrée remplies, hors pause et état
 * courant. Source unique pour le graphique de corrélation et le
 * moteur de conseil : cette fonction expose les mêmes blocages que
 * evaluateMode2 parti du mode 1, elle ne réécrit pas la règle.
 * incomingTempC est l'air entrant P1 en historique/verdict frais,
 * ou la température extérieure prévue dans le programme.
 */
export function conditionsEntreeInstantaneesRemplies(
  c: Mode2Conditions, config: Mode2Config,
): boolean {
  return entryBlockers(c, config).length === 0;
}

/** Sorties de confort immédiates, avant la durée minimale. */
function comfortExits(raw: Mode2Conditions, rawConfig: Mode2Config): string[] {
  const c = sanitizeConditions(raw);
  const config = sanitizeConfig(rawConfig);
  const exits: string[] = [];
  if (c.salonRhPct !== null && c.salonRhPct <= MODE2_EXIT_RH_PCT) {
    exits.push(
      `humidité du salon redescendue à ${fmtFr(c.salonRhPct, 0)} % HR `
      + `(borne basse ${MODE2_EXIT_RH_PCT} %) : assez sec, retour mode 1`);
  }
  if (c.salonTempC !== null && c.salonTempC < config.salonExitTempC) {
    exits.push(
      `salon à ${fmtFr(c.salonTempC)} °C, sous le seuil de `
      + `${fmtFr(config.salonExitTempC)} °C : retour mode 1 pour ne pas refroidir`);
  }
  const coldNight = isMildSeasonNight(c) && c.incomingTempC !== null
    && c.incomingTempC < config.outdoorExitTempC;
  if (c.incomingTempC !== null
    && c.incomingTempC < config.outdoorExitTempC && !coldNight) {
    exits.push(
      `extérieur à ${fmtFr(c.incomingTempC)} °C, sous le seuil de `
      + `${fmtFr(config.outdoorExitTempC)} °C : retour mode 1`);
  }
  if (isNightHour(c.t) && !isMildSeasonNight(c)) {
    exits.push(c.seasonCode === 1
      ? 'la nuit d’hiver tombe (22 h-6 h, Saison 1) : retour mode 1'
      : 'la nuit tombe (22 h-6 h), saison VMI inconnue : retour mode 1 par prudence');
  } else if (coldNight) {
    exits.push(
      `nuit trop froide : extérieur à ${fmtFr(c.incomingTempC!)} °C, sous le `
      + `seuil de ${fmtFr(config.outdoorExitTempC)} °C : retour mode 1`);
  }
  return exits;
}

export function evaluateMode2(
  rawState: Mode2State, rawConditions: Mode2Conditions, rawConfig: Mode2Config,
): Mode2Decision {
  const c = sanitizeConditions(rawConditions);
  const config = sanitizeConfig(rawConfig);
  const state: Mode2State = {
    phase: rawState.phase,
    since: Number.isFinite(rawState.since) ? rawState.since : c.t,
  };
  const warnings = warningsFor(c, config);
  const { entry, exit } = deltaHaThresholds(c.salonTempC, c.incomingTempC);
  const base = { warnings, entryDeltaHa: entry, exitDeltaHa: exit };
  const advisedMode = (): 2 | 3 =>
    c.deltaHa !== null && c.deltaHa > config.mode3DeltaHa ? 3 : 2;

  if (state.phase === 'indetermine') {
    // Sortie du mode 2 non vérifiable (dernier relevé mode 2 trop
    // vieux, bloc au-delà de fenêtre + pause, ou aucun relevé avec
    // mode) : on ne sait pas dans quel mode est l'appareil, même si
    // les mesures fraîches sont favorables. Indéterminé distinct,
    // retour manuel conseillé, jamais « déjà revenu en mode 1 ».
    const ageMs = c.t - state.since;
    const age = ageMs >= 3_600_000
      ? `dernier relevé mode 2 il y a ${Math.round(ageMs / 3_600_000)} h`
      : ageMs > 0
        ? `dernier relevé mode 2 il y a ${Math.round(ageMs / 60_000)} min`
        : 'aucun relevé avec mode récent';
    return {
      ...base, phase: 'indetermine', action: 'indetermine', mode: 1,
      category: 'indetermine',
      reasons: [
        `état indéterminé : ${age}, sortie du mode 2 non vérifiable ; `
        + 'si tu es en mode 2, reviens manuellement en mode 1, puis '
        + 'pause de 1 h avant nouvelle vérification sur mesures fraîches'],
      nextState: { phase: 'pause', since: Number.isFinite(c.t) ? c.t : state.since },
    };
  }

  if (state.phase === 'pause' && c.t < state.since + MODE2_PAUSE_MS) {
    const until = new Date(state.since + MODE2_PAUSE_MS);
    return {
      ...base, phase: 'pause', action: 'pause', mode: 1, category: 'pause',
      reasons: [
        `pause après la fenêtre mode 2, jusqu’à ${until.getHours()} h`
        + `${until.getMinutes() ? ` ${String(until.getMinutes()).padStart(2, '0')}` : ''} : `
        + 'ensuite nouvelle vérification complète sur mesures fraîches'],
      nextState: state,
    };
  }

  if (state.phase === 'mode2') {
    const elapsed = c.t - state.since;
    const exits = comfortExits(c, config);
    if (elapsed >= MODE2_MAX_MS) {
      exits.push('fenêtre de 4 h écoulée : retour mode 1, pause de 1 h, '
        + 'puis nouvelle vérification avant reprise éventuelle');
    }
    if (exits.length > 0) {
      return {
        ...base, phase: 'pause', action: 'sortir', mode: 1, category: 'sortie',
        reasons: exits, nextState: { phase: 'pause', since: c.t },
      };
    }
    // Inconnu ne vaut jamais favorable (audit ChatGPT 17/12) : sans
    // mesures essentielles, on ne prolonge pas une fenêtre mode 2.
    if (!Number.isFinite(c.t) || c.salonTempC === null || c.salonRhPct === null
      || c.incomingTempC === null || c.deltaHa === null || exit === null) {
      return {
        ...base, phase: 'pause', action: 'sortir', mode: 1, category: 'indetermine',
        reasons: ['données essentielles inconnues ou invalides pendant une '
          + 'fenêtre mode 2 : état indéterminé, si tu es en mode 2, '
          + 'reviens manuellement en mode 1, puis pause de 1 h avant '
          + 'nouvelle vérification complète quand les mesures reviennent'],
        nextState: { phase: 'pause', since: Number.isFinite(c.t) ? c.t : state.since },
      };
    }
    if (c.deltaHa !== null && exit !== null && c.deltaHa < exit) {
      if (elapsed >= MODE2_MIN_MS) {
        const [deltaTxt, exitTxt] = signedPair(c.deltaHa, exit);
        return {
          ...base, phase: 'pause', action: 'sortir', mode: 1, category: 'sortie',
          reasons: [
            `écart ΔHA ${deltaTxt} g/m³ retombé sous le seuil de `
            + `sortie de ${exitTxt} g/m³ : monter ne sèche plus assez `
            + 'pour la chaleur perdue, retour mode 1 puis pause de 1 h'],
          nextState: { phase: 'pause', since: c.t },
        };
      }
      return {
        ...base, phase: 'mode2', action: 'rester-mode2', mode: advisedMode(),
        category: 'mode2',
        reasons: [
          `écart ΔHA ${signed(c.deltaHa)} g/m³ sous le seuil de sortie, `
          + 'mais fenêtre de moins d’1 h : on laisse passer le bruit des '
          + 'capteurs avant de décider (les sorties de confort, elles, '
          + 'restent immédiates)'],
        nextState: state,
      };
    }
    return {
      ...base, phase: 'mode2', action: 'rester-mode2', mode: advisedMode(),
      category: advisedMode() === 3 ? 'mode3' : 'mode2',
      reasons: [
        `${nightLabel(c)}`
        + `fenêtre mode ${advisedMode()} en cours, conditions toujours `
        + `favorables (ΔHA ${signed(c.deltaHa)} g/m³)`],
      nextState: state,
    };
  }

  // Mode 1 (ou pause écoulée) : entrée seulement si tout est réuni.
  const blockers = entryBlockers(c, config);
  if (blockers.length > 0) {
    return {
      ...base, phase: 'mode1', action: 'rester-mode1', mode: 1,
      category: blockers[0]!.category, reasons: blockers.map((b) => b.text),
      nextState: { phase: 'mode1', since: state.phase === 'mode1' ? state.since : c.t },
    };
  }
  return {
    ...base, phase: 'mode2', action: 'entrer', mode: advisedMode(),
    category: advisedMode() === 3 ? 'mode3' : 'mode2',
    reasons: [
      `${nightLabel(c)}`
      + `conditions remplies : salon assez chaud et assez humide, air `
      + `entrant plus sec en absolu (ΔHA ${signed(c.deltaHa!)} g/m³, `
      + `seuil d’entrée ${signed(entry!)} g/m³) : fenêtre mode `
      + `${advisedMode()} possible, bornée à 4 h, pause de 1 h ensuite`],
    nextState: { phase: 'mode2', since: c.t },
  };
}

/** Rejoue la règle sur une série de conditions (simulation, tests). */
export function simulateMode2(
  samples: Mode2Conditions[], config: Mode2Config,
  initial: Mode2State = { phase: 'mode1', since: samples[0]?.t ?? 0 },
): Mode2Decision[] {
  let state = initial;
  return samples.map((sample) => {
    const decision = evaluateMode2(state, sample, config);
    state = decision.nextState;
    return decision;
  });
}

/**
 * État explicite déduit de l'historique réel : fenêtre mode 2 en
 * cours (début du bloc contigu, trous ≤ 3 h), pause si le mode 2
 * vient de se terminer il y a moins d'1 h, sinon mode 1.
 */
export function deriveMode2State(rows: PreparedRow[], now: number): Mode2State {
  const sorted = [...rows]
    .filter((r) => r.record.mode !== null && r.record.t <= now)
    .sort((a, b) => a.record.t - b.record.t);
  const last = sorted[sorted.length - 1];
  // Aucun relevé avec mode : donnée absente, état indéterminé.
  if (!last) return { phase: 'indetermine', since: now };
  // Historique trop vieux : l'état réel est inconnu. Ne pas inventer
  // une fenêtre mode 2 ou une pause à partir d'un relevé ancien, et
  // ne pas rendre « mode 1 » si le dernier mode connu est le mode 2 :
  // sa sortie n'est pas vérifiable, c'est un indéterminé daté du
  // relevé. Un dernier relevé mode 1, même ancien, prouve au moins
  // que la sortie a eu lieu.
  if (!isHistoryFresh(last.record.t, now, HISTORY_STATE_MAX_AGE_MS)) {
    return last.record.mode !== null && last.record.mode >= 2
      ? { phase: 'indetermine', since: last.record.t }
      : { phase: 'mode1', since: now };
  }
  if (last.record.mode !== 1 && last.record.mode !== null && last.record.mode >= 2) {
    let since = last.record.t;
    for (let i = sorted.length - 1; i > 0; i--) {
      const prev = sorted[i - 1]!.record;
      const cur = sorted[i]!.record;
      if (prev.mode === null || prev.mode < 2) break;
      if (cur.t - prev.t > HISTORY_STATE_MAX_AGE_MS) break;
      since = prev.t;
    }
    // Fenêtre maximale + pause écoulées : même si le dernier relevé
    // mode 2 est récent dans un bloc ancien, l'état ne peut plus
    // être cette fenêtre.
    if (now >= since + MODE2_MAX_MS + MODE2_PAUSE_MS) {
      // Fenêtre maximale et pause écoulées alors que le dernier
      // relevé dit encore mode 2 : sortie non vérifiable, indéterminé
      // daté du dernier relevé, pas un mode 1 inventé.
      return { phase: 'indetermine', since: last.record.t };
    }
    return { phase: 'mode2', since };
  }
  const lastMode2 = [...sorted].reverse()
    .find((r) => r.record.mode !== null && r.record.mode >= 2);
  if (lastMode2 && now - lastMode2.record.t < MODE2_PAUSE_MS
    && last.record.t - lastMode2.record.t <= HISTORY_STATE_MAX_AGE_MS) {
    return { phase: 'pause', since: lastMode2.record.t };
  }
  return { phase: 'mode1', since: last.record.t };
}

/** Alias français de la fonction pure d'évaluation, étape 2 du 18/12/2026. Horloge portée par conditions.t, aucun Date.now() interne. */
export const evaluerMode2 = evaluateMode2;
