import type { HistoryStatus } from '../ble/types';

/**
 * Téléchargement automatique des nouvelles lignes à chaque connexion
 * (demande Alexis 15/12/2026), une seule fois par session : le
 * segment borné arrête en quelques secondes, plus de traversée
 * complète imposée. Décision pure, testable sans Bluetooth.
 *
 * Isolation (build 136) : jamais dès le seul statut « connecté ».
 * La session doit avoir terminé son premier polling borné et sa mise
 * à l'heure (autoHistoryReadyAt de la même session), sinon le
 * transfert suspend les mesures et son flood résiduel laisse tous
 * les flux figés.
 */
export function shouldAutoDownload(input: {
  connected: boolean;
  connectedAt: number | null;
  autoHistoryReadyAt: number | null;
  lastAttemptedConnectedAt: number | null;
  historyStatus: HistoryStatus;
}): boolean {
  if (!input.connected || input.connectedAt === null) return false;
  if (input.autoHistoryReadyAt === null
    || input.autoHistoryReadyAt < input.connectedAt) return false;
  if (input.connectedAt === input.lastAttemptedConnectedAt) return false;
  return input.historyStatus !== 'downloading';
}
