/**
 * Conditions intérieur / air entrant pour l'Accueil : température,
 * humidité relative et absolue des deux côtés, et leurs différences.
 * Source : valeurs live si connecté ; déconnecté, la plus récente entre
 * la dernière session et le dernier relevé historique valide
 * (placeholders et champs exclus écartés via usableValue), étiquetée
 * 'session' ou 'history' pour ne pas la confondre avec du direct.
 * Convention : Δ = intérieur − entrant ; ΔHA positif = air entrant
 * plus sec que l'air intérieur.
 */
import { psychroPair } from './psychrometry';
import { usableValue, type PreparedRow } from './quality';

export interface SideConditions {
  temp: number | null;
  rh: number | null;
  ha: number | null;
}

export interface ConditionsSnapshot {
  source: 'live' | 'session' | 'history';
  at: number;
  indoor: SideConditions;
  /** Air entrant (sonde d'entrée supposée), pas forcément l'extérieur brut. */
  incoming: SideConditions;
  deltaTemp: number | null;
  deltaRh: number | null;
  deltaHa: number | null;
}

export interface LiveConditionsInput {
  connected: boolean;
  at: number | undefined;
  roomTemp: number | null;
  roomRh: number | null;
  incomingTemp: number | null;
  incomingRh: number | null;
}

function build(
  source: ConditionsSnapshot['source'], at: number,
  inTemp: number | null, inRh: number | null,
  outTemp: number | null, outRh: number | null,
): ConditionsSnapshot {
  const psychro = psychroPair(inTemp, inRh, outTemp, outRh);
  const diff = (a: number | null, b: number | null): number | null =>
    a !== null && b !== null ? a - b : null;
  return {
    source, at,
    indoor: { temp: inTemp, rh: inRh, ha: psychro.haIn },
    incoming: { temp: outTemp, rh: outRh, ha: psychro.haOut },
    deltaTemp: diff(inTemp, outTemp),
    deltaRh: diff(inRh, outRh),
    deltaHa: psychro.deltaHa,
  };
}

export function latestConditions(
  rows: PreparedRow[], live: LiveConditionsInput,
): ConditionsSnapshot | null {
  const hasLive = live.at !== undefined
    && (live.roomTemp !== null || live.roomRh !== null
      || live.incomingTemp !== null || live.incomingRh !== null);
  if (live.connected && hasLive) {
    return build('live', live.at!,
      live.roomTemp, live.roomRh, live.incomingTemp, live.incomingRh);
  }
  let history: ConditionsSnapshot | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.placeholder) continue;
    const inTemp = usableValue(row, 'salonTemp');
    const inRh = usableValue(row, 'salonHumidity');
    const outTemp = usableValue(row, 'incomingTemp');
    const outRh = usableValue(row, 'incomingHumidity');
    if (inTemp === null && inRh === null && outTemp === null && outRh === null) continue;
    history = build('history', row.record.t, inTemp, inRh, outTemp, outRh);
    break;
  }
  // Déconnecté : valeurs de la dernière session seulement si elles sont
  // plus récentes que le dernier relevé historique, sinon l'historique.
  if (hasLive && (history === null || live.at! > history.at)) {
    return build('session', live.at!,
      live.roomTemp, live.roomRh, live.incomingTemp, live.incomingRh);
  }
  return history;
}
