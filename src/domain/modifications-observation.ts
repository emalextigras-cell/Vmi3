/** Métadonnées des trois modifications en observation, étape 6 du 18/12/2026.
 * Configuration, pas documentation. Aucune n'est branchée sur le verdict frais. */
export interface ModificationObservation {
  id: string;
  titre: string;
  observe: string;
  criterePassageActif: string;
  dateRevue: string;
}

export const MODIFICATIONS_OBSERVATION: ModificationObservation[] = [
  {
    id: 'temp-prudente-dispersion',
    titre: 'Température prévue prudente médiane − 1,5 × dispersion',
    observe: 'annonces, confirmées, nuisibles, manquées, soirs 19 h–22 h',
    criterePassageActif: 'comparaison directe quantile 31,5 % mêmes jours : au moins 20 % d’annonces fausses en moins, au plus 0 confirmée perdue, hiver et intersaison humide',
    dateRevue: 'printemps 2027, après intersaison humide',
  },
  {
    id: 'annonce-limite-48',
    titre: 'Annonce limite dès humidité prévue 48 %',
    observe: 'confirmées gagnées, nuisibles ajoutés, bruit d’annonce',
    criterePassageActif: 'au moins 1 confirmée gagnée, 0 nuisible ajouté, nuisible = annonce suivie d’un verdict frais salon sous 19 °C ou ΔHA négatif, hiver et intersaison',
    dateRevue: 'printemps 2027, après intersaison humide',
  },
  {
    id: 'stock-lent-9',
    titre: 'Stock d’humidité lent au moins environ 9 g/m³',
    observe: 'stock filtré, annonces dégradées, confirmées conservées ou perdues, humidité salon au-dessus de 65 % en mode 2',
    criterePassageActif: 'seuil 9 g/m³ et tau calibrés sur hiver et printemps : annonces fausses réduites d’au moins 20 % sans confirmée perdue, au-delà du critère humidité salon 50 %',
    dateRevue: 'printemps 2027, après calibration',
  },
];
