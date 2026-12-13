/** Helpers purs du noyau BLE (extraits de session.ts, audit 2026-12-13). */

export class StepTimeout extends Error {
  constructor(step: string, ms: number) {
    super(`Délai dépassé (${ms} ms) à l’étape ${step}.`);
    this.name = 'TimeoutError';
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, step: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new StepTimeout(step, ms)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e: unknown) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}

/**
 * Activation de notifications restée pendante (timeout) : la promesse
 * startNotifications() non résolue bloque la file GATT de Chrome, donc
 * aucune écriture/polling ne passera sur cette liaison. La tentative doit
 * être abandonnée (déconnexion) puis réessayée, pas dégradée.
 */
export class NotificationTimeout extends Error {
  constructor(readonly stepName: string, cause: Error) {
    super(cause.message);
    this.name = 'TimeoutError';
  }
}

/** Échec réessayable dans la boucle bornée, avec une autre stratégie. */
export class RetryableAttempt extends Error {
  constructor(readonly reason: string, cause: Error) {
    super(cause.message);
    this.name = cause.name;
  }
}

export interface AttemptStrategy {
  name: string;
  commandFirst: boolean;
  skipNotifications: boolean;
  fullDiscovery: boolean;
  preNotificationDelay: boolean;
  settleAfterConnect: boolean;
}

/**
 * Stratégies variées par tentative (cas réel 2026-12-12 19:05 : répéter la
 * même séquence a échoué 2 fois, puis cache GATT incohérent NotFoundError).
 */
export function strategyFor(attempt: number, native = false): AttemptStrategy {
  // En natif (app Android), pas de file GATT Chrome à contourner :
  // découverte complète directe dès la première tentative, activation
  // standard comme VMI+, aucune stabilisation. Cas réel 2026-12-13 :
  // sans découverte complète, le cache GATT Android répondait service
  // introuvable et seule la tentative 3 (15 s + 12 s d'attentes) passait.
  if (native) {
    if (attempt <= 1) return { name: 'natif découverte complète (télémétrie d’abord)', commandFirst: false, skipNotifications: false, fullDiscovery: true, preNotificationDelay: false, settleAfterConnect: false };
    if (attempt === 2) return { name: 'natif découverte complète (commande d’abord)', commandFirst: true, skipNotifications: false, fullDiscovery: true, preNotificationDelay: false, settleAfterConnect: false };
    return { name: 'natif découverte complète (télémétrie d’abord, dernier essai)', commandFirst: false, skipNotifications: false, fullDiscovery: true, preNotificationDelay: false, settleAfterConnect: false };
  }
  if (attempt <= 1) return { name: 'sans activation des notifications + sonde polling', commandFirst: false, skipNotifications: true, fullDiscovery: false, preNotificationDelay: false, settleAfterConnect: false };
  if (attempt === 2) return { name: 'standard (télémétrie d’abord)', commandFirst: false, skipNotifications: false, fullDiscovery: false, preNotificationDelay: false, settleAfterConnect: false };
  return { name: 'commande d’abord + stabilisation longue + découverte complète', commandFirst: true, skipNotifications: false, fullDiscovery: true, preNotificationDelay: true, settleAfterConnect: true };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const errorName = (e: unknown): string => (e instanceof Error ? e.name : 'Error');
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

