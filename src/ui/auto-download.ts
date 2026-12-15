import type { HistoryStatus } from '../ble/types';

/**
 * Téléchargement automatique des nouvelles lignes à chaque connexion
 * (demande Alexis 15/12/2026), une seule fois par session : le
 * segment borné arrête en quelques secondes, plus de traversée
 * complète imposée. Décision pure, testable sans Bluetooth.
 */
export function shouldAutoDownload(input: {
  connected: boolean;
  connectedAt: number | null;
  lastAttemptedConnectedAt: number | null;
  historyStatus: HistoryStatus;
}): boolean {
  if (!input.connected || input.connectedAt === null) return false;
  if (input.connectedAt === input.lastAttemptedConnectedAt) return false;
  return input.historyStatus !== 'downloading';
}
