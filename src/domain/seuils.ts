/** Constantes nommées de la règle mode 2, source docs/regle-mode2-2026-12-18.md. */
// Entrée humidité salon, règle 18/12/2026.
export const SEUIL_ENTREE_HR_SALON_PCT = 50;
// Sortie humidité salon, hystérésis, règle 18/12/2026.
export const SEUIL_SORTIE_HR_SALON_PCT = 45;
// Durée minimale anti-oscillation ΔHA, règle 18/12/2026.
export const DUREE_MIN_MODE2_MS = 3_600_000;
// Fenêtre mode 2 maximale, règle 18/12/2026.
export const DUREE_MAX_MODE2_MS = 4 * 3_600_000;
// Pause après sortie, règle 18/12/2026.
export const PAUSE_MODE2_MS = 3_600_000;
// Début nuit bloquante, règle 18/12/2026.
export const NUIT_DEBUT_H = 22;
// Fin nuit bloquante, règle 18/12/2026.
export const NUIT_FIN_H = 6;
// Plancher ΔHA entrée, règle 18/12/2026.
export const DELTA_HA_ENTREE_PLANCHER = 1;
// Coefficient ΔHA entrée par degré d'écart, règle 18/12/2026.
export const DELTA_HA_ENTREE_PAR_DEGRE = 0.09;
// Plancher ΔHA sortie, règle 18/12/2026.
export const DELTA_HA_SORTIE_PLANCHER = 0.5;
// Coefficient ΔHA sortie par degré d'écart, règle 18/12/2026.
export const DELTA_HA_SORTIE_PAR_DEGRE = 0.045;
// Entrée salon dérivée : seuil de sortie réglable + marge, pas constante absolue 19,5. Règle 18/12/2026.
// Marge entrée salon au-dessus du seuil de sortie réglable, règle 18/12/2026.
export const MARGE_ENTREE_SALON_C = 0.5;
// Entrée extérieur dérivée : seuil de sortie réglable + marge, pas constante absolue 6. Règle 18/12/2026.
// Marge entrée extérieur au-dessus du seuil de sortie réglable, règle 18/12/2026.
export const MARGE_ENTREE_EXT_C = 1;
// Facteur fenêtre franche programme, règle 18/12/2026.
export const FACTEUR_FENETRE_FRANCHE = 1.5;
