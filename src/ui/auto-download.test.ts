import { describe, expect, it } from 'vitest';
import { shouldAutoDownload } from './auto-download';

describe('téléchargement automatique à la connexion', () => {
  it('une fois par session, pas en boucle', () => {
    expect(shouldAutoDownload({
      connected: true, connectedAt: 1000,
      lastAttemptedConnectedAt: null, historyStatus: 'idle',
    })).toBe(true);
    expect(shouldAutoDownload({
      connected: true, connectedAt: 1000,
      lastAttemptedConnectedAt: 1000, historyStatus: 'done',
    })).toBe(false);
    expect(shouldAutoDownload({
      connected: true, connectedAt: 2000,
      lastAttemptedConnectedAt: 1000, historyStatus: 'done',
    })).toBe(true);
  });
  it('jamais déconnecté ni pendant un transfert', () => {
    expect(shouldAutoDownload({
      connected: false, connectedAt: null,
      lastAttemptedConnectedAt: null, historyStatus: 'idle',
    })).toBe(false);
    expect(shouldAutoDownload({
      connected: true, connectedAt: 1000,
      lastAttemptedConnectedAt: null, historyStatus: 'downloading',
    })).toBe(false);
  });
});
