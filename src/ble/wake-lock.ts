/**
 * Screen Wake Lock — maintien de l'écran allumé pendant la session et
 * surtout pendant le téléchargement d'historique (plusieurs minutes de
 * flood 0x30 : si l'écran s'éteint, Chrome peut suspendre la page et
 * perdre des fragments non acquittés).
 *
 * Règles :
 * - demandé dès la connexion, garanti à nouveau au démarrage du transfert ;
 * - libéré à la fin/annulation du transfert et à la déconnexion ;
 * - le navigateur libère le verrou quand la page est masquée :
 *   ré-acquisition sur visibilitychange au retour visible tant qu'on le veut ;
 * - échec silencieux : non supporté ou refusé = transfert sans maintien
 *   d'écran, jamais d'erreur bloquante (juste une ligne de diagnostic).
 */

export interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
  addEventListener?(type: 'release', listener: () => void): void;
  removeEventListener?(type: 'release', listener: () => void): void;
}

export interface WakeLockLike {
  request(type: 'screen'): Promise<WakeLockSentinelLike>;
}

export interface VisibilityLike {
  visibilityState?: string;
  hidden?: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export type WakeLockEvent =
  | 'acquired' | 'released' | 'released-by-system' | 'refused' | 'unsupported';

export class ScreenWakeLock {
  private sentinel: WakeLockSentinelLike | null = null;
  private pending = false;
  private wanted = false;
  private lastNotified: string | null = null;

  constructor(
    private readonly api: WakeLockLike | undefined,
    private readonly visibility: VisibilityLike | undefined,
    private readonly onChange: (held: boolean, event: WakeLockEvent, detail?: string) => void,
  ) {
    this.visibility?.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  get supported(): boolean { return this.api !== undefined; }

  get held(): boolean { return this.sentinel !== null && this.sentinel.released !== true; }

  /** Demande (ou re-demande) le verrou ; sans effet si déjà tenu/en cours. */
  acquire(): void {
    this.wanted = true;
    void this.request();
  }

  /** Libère le verrou et cesse de le vouloir (fin/annulation/déconnexion). */
  release(): void {
    this.wanted = false;
    const sentinel = this.sentinel;
    this.sentinel = null;
    if (!sentinel) return;
    sentinel.removeEventListener?.('release', this.onSentinelRelease);
    void sentinel.release().catch(() => { /* échec silencieux */ });
    this.notify(false, 'released');
  }

  dispose(): void {
    this.visibility?.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.release();
  }

  private onVisibilityChange = (): void => {
    // Retour visible pendant qu'on veut le verrou (session/transfert) :
    // le navigateur l'a libéré en masquant la page, on le reprend.
    if (this.wanted && this.isVisible()) void this.request();
  };

  private onSentinelRelease = (): void => {
    if (!this.sentinel) return;
    this.sentinel = null;
    this.notify(false, 'released-by-system');
  };

  private isVisible(): boolean {
    if (!this.visibility) return true;
    if (this.visibility.visibilityState) return this.visibility.visibilityState === 'visible';
    return this.visibility.hidden !== true;
  }

  private notify(held: boolean, event: WakeLockEvent, detail?: string): void {
    const key = `${event}:${detail ?? ''}`;
    if (key === this.lastNotified && !held) return; // pas de spam diagnostic
    this.lastNotified = key;
    this.onChange(held, event, detail);
  }

  private async request(): Promise<void> {
    if (!this.wanted || this.held || this.pending) return;
    if (!this.api) {
      this.notify(false, 'unsupported');
      return;
    }
    // Page masquée : la demande serait refusée, visibilitychange réessaiera.
    if (!this.isVisible()) return;
    this.pending = true;
    try {
      const sentinel = await this.api.request('screen');
      if (!this.wanted) {
        // Libéré entre-temps (fin de transfert/déconnexion) : ne pas tenir.
        await sentinel.release().catch(() => { /* échec silencieux */ });
        return;
      }
      this.sentinel = sentinel;
      sentinel.addEventListener?.('release', this.onSentinelRelease);
      this.notify(true, 'acquired');
    } catch (e) {
      // Refusé (batterie, permissions…) : silencieux, le transfert continue.
      this.notify(false, 'refused', e instanceof Error ? e.name : 'Error');
    } finally {
      this.pending = false;
    }
  }
}
