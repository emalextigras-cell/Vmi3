/** Observation des trois modifications, étape 7 du 18/12/2026.
 * Définies pour l'observation, sans pouvoir bloquant ; valeurs non
 * affichées ni journalisées tant que le journal n'est pas branché,
 * sans changer le verdict frais. */
export interface ObservationModification {
  id: string;
  texte: string;
}

export function observationsMode2(input: {
  stockLent: number | null;
  salonRhPct: number | null;
}): ObservationModification[] {
  const out: ObservationModification[] = [];
  out.push({
    id: 'temp-prudente-dispersion',
    texte: 'température prudente par dispersion : observation, décision inchangée',
  });
  out.push({
    id: 'annonce-limite-48',
    texte: input.salonRhPct !== null && input.salonRhPct >= 48
      ? 'humidité prévue au moins 48 % : limite possible en observation'
      : 'humidité prévue sous 48 % : pas de limite en observation',
  });
  out.push({
    id: 'stock-lent-9',
    texte: input.stockLent === null
      ? 'stock lent inconnu : observation seulement'
      : input.stockLent >= 9
        ? `stock lent ${input.stockLent.toFixed(1).replace('.', ',')} g/m³, maison chargée en observation`
        : `stock lent ${input.stockLent.toFixed(1).replace('.', ',')} g/m³, maison déchargée en observation`,
  });
  return out;
}
