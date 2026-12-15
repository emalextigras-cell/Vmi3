import { describe, expect, it } from 'vitest';
import { shouldAutoDownload } from './auto-download';

describe('téléchargement automatique à la connexion', () => {
  it('une fois par session, pas en boucle', () => {
    expect(shouldAutoDownload({
      connected: true, connectedAt: 1000, autoHistoryReadyAt: 1100,
      lastAttemptedConnectedAt: null, historyStatus: 'idle',
    })).toBe(true);
    expect(shouldAutoDownload({
      connected: true, connectedAt: 1000, autoHistoryReadyAt: 1100,
      lastAttemptedConnectedAt: 1000, historyStatus: 'done',
    })).toBe(false);
    expect(shouldAutoDownload({
      connected: true, connectedAt: 2000, autoHistoryReadyAt: 2100,
      lastAttemptedConnectedAt: 1000, historyStatus: 'done',
    })).toBe(true);
  });
  it('jamais avant le premier polling de la session (build 136)', () => {
    // Diagnostic exact : statut connecté, historique parti aussitôt,
    // aucun flux reçu. Le signal prêt doit appartenir à cette session.
    expect(shouldAutoDownload({
      connected: true, connectedAt: 1000, autoHistoryReadyAt: null,
      lastAttemptedConnectedAt: null, historyStatus: 'idle',
    })).toBe(false);
    expect(shouldAutoDownload({
      connected: true, connectedAt: 2000, autoHistoryReadyAt: 1100,
      lastAttemptedConnectedAt: null, historyStatus: 'idle',
    })).toBe(false);
  });
  it('jamais déconnecté ni pendant un transfert', () => {
    expect(shouldAutoDownload({
      connected: false, connectedAt: null, autoHistoryReadyAt: null,
      lastAttemptedConnectedAt: null, historyStatus: 'idle',
    })).toBe(false);
    expect(shouldAutoDownload({
      connected: true, connectedAt: 1000, autoHistoryReadyAt: 1100,
      lastAttemptedConnectedAt: null, historyStatus: 'downloading',
    })).toBe(false);
  });
});
