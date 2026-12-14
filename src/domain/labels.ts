/**
 * Étiquettes sourcées (lot 14/12/2026, demande Alexis : on ne suppose pas).
 *
 * Source : documentation publique EnOcean du projet ventilairsec2mqtt
 * (ceddelam) et des projets antérieurs qu'il crédite. Ce n'est PAS une
 * documentation officielle Ventilairsec, et rien n'est confirmé sur le
 * firmware 6.4.2 d'Alexis (le projet est testé sur firmware 3.7).
 * Chaque étiquette porte donc sa source dans l'UI (SOURCE_NOTE), et les
 * codes inconnus restent bruts, jamais interprétés.
 *
 * Non renommés volontairement : Event (les valeurs BLE 00/01/13/20/33/35
 * ne correspondent pas à l'événement EnOcean documenté) et TRMN (absent
 * du protocole EnOcean décrit, formule non établie).
 */
export const SOURCE_NOTE =
  'Étiquettes mode, saison, état système, panne et sondes : selon '
  + 'documentation publique EnOcean (ventilairsec2mqtt et projets '
  + 'antérieurs), non confirmé sur firmware 6.4.2. Codes inconnus '
  + 'rapportés bruts, sans interprétation.';

const MODE_NAMES: Record<number, string> = {
  0: 'arrêt', 1: 'Eco', 2: 'Standard', 3: 'Comfort',
};
const SEASON_NAMES: Record<number, string> = {
  // Saison 0 = été documenté. Chez Alexis, le bloc observé est un
  // épisode chaud réel de mi-octobre 2026 (compteur 159-162 j, entre
  // deux blocs Saison 2), pas des essais d'usine : jamais étiqueté
  // comme tel, jamais exclu des analyses (voir regulation.ts).
  0: 'été (documenté)', 1: 'hiver', 2: 'intersaison',
};
const SYSTEM_STATE_NAMES: Record<number, string> = {
  0: 'boost', 1: 'vacances', 2: 'standby', 3: 'débit fixe', 4: 'normal',
};

/** « Mode 1 — Eco » si documenté, sinon « Mode 7 (brut, non documenté) ». */
export function modeLabel(code: number): string {
  const name = MODE_NAMES[code];
  return name ? `Mode ${code} — ${name}` : `Mode ${code} (brut, non documenté)`;
}

/** « Saison 1 — hiver » si documentée, sinon brute. Saison 0 porte
 * « (documenté) » : l'été n'est pas encore observé en pleine saison
 * chez Alexis, seul un épisode chaud d'octobre l'a déclenché. */
export function seasonLabel(code: number): string {
  const name = SEASON_NAMES[code];
  return name ? `Saison ${code} — ${name}` : `Saison ${code} (brut, non documentée)`;
}

export function systemStateLabel(code: number): string {
  const name = SYSTEM_STATE_NAMES[code];
  return name
    ? `État système ${code} — ${name}`
    : `État système ${code} (brut, non documenté)`;
}

/** Seul 0 = aucune est étiqueté ; les autres codes Panne BLE ne sont pas
 * prouvés identiques aux codes d'erreur EnOcean, ils restent bruts. */
export function failureLabel(code: number): string {
  return code === 0
    ? 'Panne 0 — aucune'
    : `Panne ${code} (brut, signification non documentée)`;
}

/**
 * Cons Res : corrigé par l'observation d'Alexis (14/12/2026) — 4 °C est
 * le minimum par défaut, on ne peut pas descendre en dessous ; la plage
 * documentée au-dessus est 12–18 °C. Jamais étiqueté « désactivé » :
 * le préchauffage a été observé actif sous ~4 °C extérieurs chez lui.
 */
export function consResLabel(value: number): string {
  return value === 4
    ? 'Cons Res 4 °C — consigne préchauffage au minimum par défaut '
      + '(plage documentée 12–18 °C)'
    : `Cons Res ${value} °C — consigne préchauffage `
      + '(minimum 4 °C par défaut, plage documentée 12–18 °C)';
}

/** Cons HydroR : 0 = option absente selon la documentation, à confirmer
 * sur cette installation ; étiquette prudente. */
export function consHydroRLabel(value: number): string {
  return value === 0
    ? 'Cons HydroR 0 — option Hydro’R absente à confirmer'
    : `Cons HydroR ${value} °C — consigne Hydro’R supposée, à confirmer`;
}

/** Cons Dp : consigne de pression différentielle supposée, brut/10,
 * unité Pa non confirmée (cohérence numérique constatée chez Alexis :
 * 112 → 11,2, pression moteur médiane à 121 m³/h). */
export function consDpLabel(value: number): string {
  const scaled = (value / 10).toLocaleString('fr-FR', {
    minimumFractionDigits: 1, maximumFractionDigits: 1,
  });
  return `Cons Dp ${value} — consigne de pression différentielle `
    + `supposée (${scaled}, brut/10, unité Pa non confirmée)`;
}

/** Sondes internes documentées : P0 sortie résistances, P1 entrée d'air. */
export const PROBE_LABELS = {
  probe: 'Sortie résistances (P0, documentée)',
  incoming: 'Entrée d’air (P1, documentée)',
} as const;
