import {
  CHAR_COMMAND, CHAR_TELEMETRY, POLL_REGISTERS, SERVICE_COMMAND, SERVICE_TELEMETRY,
  commandFrame, decodeNotification, type VmiNotification,
} from '../protocol/vmi';
import type {
  BleCharacteristic, BleDevice, BleService, BleValueEvent, BluetoothLike, DiagnosticEntry,
  LiveData, LockManagerLike, SessionSnapshot, SessionStatus,
} from './types';

export interface SessionDeps {
  bluetooth?: BluetoothLike | null;
  locks?: LockManagerLike | null;
  now?: () => number;
  timeouts?: Partial<typeof DEFAULT_TIMEOUTS>;
}

export const DEFAULT_TIMEOUTS = {
  lockMs: 5_000,
  gattConnectMs: 15_000,
  discoveryMs: 10_000,
  telemetryNotificationsMs: 8_000,
  commandNotificationsMs: 8_000,
  writeMs: 5_000,
  responseMs: 5_000,
  disconnectMs: 5_000,
  pollIntervalMs: 12_000,
  watchdogMs: 35_000,
  /** Tentatives totales de connexion (même appareil, sans rouvrir le sélecteur). */
  connectAttempts: 3,
  /** Délai avant réessai, multiplié par le numéro de tentative échouée. */
  retryDelayMs: 2_000,
  /** Attente longue avant la dernière tentative (stabilisation VMI/Chrome). */
  retryLongDelayMs: 12_000,
  /** Stabilisation après découverte, avant activation (tentatives 2+). */
  preNotificationDelayMs: 3_000,
  /** Stabilisation longue après gatt.connect (dernière tentative). */
  settleAfterConnectMs: 15_000,
  /** Stabilisation après déconnexion volontaire avant de réautoriser la connexion (cas réel : reconnexion à 1,2 s = échec systématique). */
  postDisconnectCooldownMs: 5_000,
};

const LOCK_NAME = 'vmi3-ble-session';
const MAX_DIAGNOSTIC = 200;

class StepTimeout extends Error {
  constructor(step: string, ms: number) {
    super(`Délai dépassé (${ms} ms) à l’étape ${step}.`);
    this.name = 'TimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, step: string): Promise<T> {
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
class NotificationTimeout extends Error {
  constructor(readonly stepName: string, cause: Error) {
    super(cause.message);
    this.name = 'TimeoutError';
  }
}

/** Échec réessayable dans la boucle bornée, avec une autre stratégie. */
class RetryableAttempt extends Error {
  constructor(readonly reason: string, cause: Error) {
    super(cause.message);
    this.name = cause.name;
  }
}

interface AttemptStrategy {
  name: string;
  commandFirst: boolean;
  fullDiscovery: boolean;
  preNotificationDelay: boolean;
  settleAfterConnect: boolean;
}

/**
 * Stratégies variées par tentative (cas réel 2026-12-12 19:05 : répéter la
 * même séquence a échoué 2 fois, puis cache GATT incohérent NotFoundError).
 */
function strategyFor(attempt: number): AttemptStrategy {
  if (attempt <= 1) return { name: 'standard (télémétrie d’abord)', commandFirst: false, fullDiscovery: false, preNotificationDelay: false, settleAfterConnect: false };
  if (attempt === 2) return { name: 'commande d’abord + stabilisation', commandFirst: true, fullDiscovery: false, preNotificationDelay: true, settleAfterConnect: false };
  return { name: 'stabilisation longue après connexion + découverte complète', commandFirst: false, fullDiscovery: true, preNotificationDelay: true, settleAfterConnect: true };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const errorName = (e: unknown): string => (e instanceof Error ? e.name : 'Error');
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Noyau BLE VMI3 — TypeScript pur, aucun couplage React.
 * Machine à états explicite, événements typés via snapshots immuables.
 *
 * Règles issues des problèmes réels de Vmi2 :
 * - connexion manuelle uniquement, aucune reconnexion automatique ;
 * - verrou Web Locks inter-onglets fail-closed (absent/refusé = pas de connexion) ;
 * - timeout court par étape ;
 * - activation de notifications rejetée franchement : mode dégradé explicite
 *   (la file GATT n’est pas bloquée) ; activation pendante (timeout, cas réel
 *   du 2026-12-12 à la reconnexion) : la promesse pendante bloque la file
 *   GATT de Chrome, donc abandon de la tentative, déconnexion, attente
 *   croissante et réessai borné au même appareil sans rouvrir le sélecteur —
 *   jamais de fausse session dégradée sans données ;
 * - déconnexion confirmée avant libération du verrou ;
 * - watchdog seulement quand des données sont attendues (polling actif).
 */
export class VmiBleSession {
  private readonly bluetooth: BluetoothLike | undefined;
  private readonly locks: LockManagerLike | undefined;
  private readonly now: () => number;
  private readonly timeouts: typeof DEFAULT_TIMEOUTS;
  private readonly listeners = new Set<(s: SessionSnapshot) => void>();

  private status: SessionStatus = 'idle';
  private device: BleDevice | null = null;
  private commandChar: BleCharacteristic | null = null;
  private telemetryChar: BleCharacteristic | null = null;
  private degradedReasons: string[] = [];
  private lastError: string | null = null;
  private data: LiveData = {};
  private diagnostic: DiagnosticEntry[] = [];
  private connectedAt: number | null = null;
  private lastValidFrameAt = 0;
  private generation = 0;
  private releaseLock: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private waiters = new Map<string, (n: VmiNotification) => void>();
  private disconnectWaiter: (() => void) | null = null;
  private lastDisconnectedAt: number | null = null;
  private statusDetail: string | null = null;
  /** Appareil connu, réutilisé pour reconnecter sans rouvrir le sélecteur. */
  private knownDevice: BleDevice | null = null;
  private listenerDevice: BleDevice | null = null;
  /** Après un échec complet, la prochaine demande repasse par le sélecteur. */
  private forceReselect = false;

  constructor(deps: SessionDeps = {}) {
    this.bluetooth = deps.bluetooth === null ? undefined : deps.bluetooth
      ?? (typeof navigator !== 'undefined'
        ? (navigator as Navigator & { bluetooth?: BluetoothLike }).bluetooth
        : undefined);
    this.locks = deps.locks === null ? undefined : deps.locks
      ?? (typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManagerLike }).locks : undefined);
    this.now = deps.now ?? Date.now;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts };
  }

  subscribe(listener: (s: SessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  snapshot(): SessionSnapshot {
    return {
      status: this.status,
      deviceName: this.device?.name ?? this.knownDevice?.name ?? null,
      degradedReasons: [...this.degradedReasons],
      lastError: this.lastError,
      data: { ...this.data },
      diagnostic: [...this.diagnostic],
      connectedAt: this.connectedAt,
      statusDetail: this.statusDetail,
      hasKnownDevice: this.knownDevice !== null && !this.forceReselect,
    };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const l of this.listeners) l(snap);
  }

  private setStatus(status: SessionStatus): void {
    this.status = status;
    this.emit();
  }

  private log(step: string, message: string, extra: Partial<DiagnosticEntry> = {}): void {
    this.diagnostic = [...this.diagnostic.slice(-(MAX_DIAGNOSTIC - 1)), { at: this.now(), step, message, ...extra }];
    this.emit();
  }

  private async step<T>(name: string, ms: number, fn: () => Promise<T>): Promise<T> {
    const started = this.now();
    this.log(name, 'début');
    try {
      const result = await withTimeout(fn(), ms, name);
      this.log(name, 'ok', { durationMs: this.now() - started });
      return result;
    } catch (e) {
      this.log(name, `échec : ${errorMessage(e)}`, { durationMs: this.now() - started, errorName: errorName(e) });
      throw e;
    }
  }

  /** Connexion manuelle. Ne jamais appeler automatiquement. `reselect` force le sélecteur. */
  async connect(options: { reselect?: boolean } = {}): Promise<void> {
    if (this.status !== 'idle' && this.status !== 'error') {
      this.log('connect', `ignoré : état ${this.status}`);
      return;
    }
    if (!this.bluetooth) {
      this.fail('Web Bluetooth indisponible : utilise Chrome sur Android (HTTPS requis).');
      return;
    }
    if (!this.locks) {
      // Fail-closed : sans Web Locks, impossible d’éviter le conflit entre onglets.
      this.fail('Web Locks indisponible : connexion refusée pour éviter un conflit entre onglets.');
      return;
    }
    const gen = ++this.generation;
    this.lastError = null;
    this.degradedReasons = [];
    try {
      this.setStatus('acquiring-lock');
      const acquired = await this.acquireLock();
      if (gen !== this.generation) return;
      if (!acquired) {
        this.fail('Une autre page VMI3 utilise déjà la liaison. Ferme ou déconnecte cette page avant de réessayer.');
        return;
      }
      await this.waitPostDisconnectCooldown(gen);
      if (gen !== this.generation) return;

      let device: BleDevice;
      if (this.knownDevice && !options.reselect && !this.forceReselect) {
        device = this.knownDevice;
        this.log('device', `appareil réutilisé (sans sélecteur) : ${device.name ?? device.id}`);
      } else {
        this.setStatus('selecting');
        // Filtres ciblés (service commande OU nom VisionAir) plutôt que
        // acceptAllDevices : autorisation et cache GATT limités à la VMI.
        device = await this.step('requestDevice', 120_000, () =>
          this.bluetooth!.requestDevice({
            filters: [{ services: [SERVICE_COMMAND] }, { namePrefix: 'VisionAir' }],
            optionalServices: [SERVICE_COMMAND, SERVICE_TELEMETRY],
          }));
        if (gen !== this.generation) return;
        this.knownDevice = device;
        this.forceReselect = false;
      }
      this.device = device;
      if (this.listenerDevice !== device) {
        this.listenerDevice?.removeEventListener('gattserverdisconnected', this.onGattDisconnected);
        device.addEventListener('gattserverdisconnected', this.onGattDisconnected);
        this.listenerDevice = device;
      }
      if (!device.gatt) throw new Error('Appareil sans serveur GATT.');

      const attempts = Math.max(1, this.timeouts.connectAttempts);
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const strategy = strategyFor(attempt);
        this.statusDetail = `Tentative ${attempt}/${attempts} — ${strategy.name}`;
        this.log('connect.attempt', `tentative ${attempt}/${attempts} — stratégie : ${strategy.name}`);
        this.degradedReasons = [];
        try {
          await this.setupAttempt(device, strategy);
        } catch (e) {
          if (gen !== this.generation) return;
          if (!(e instanceof NotificationTimeout) && !(e instanceof RetryableAttempt)) throw e;
          // Promesse pendante (file GATT bloquée) ou cache GATT incohérent :
          // on abandonne cette liaison et on réessaie autrement.
          const reason = e instanceof NotificationTimeout
            ? `${e.stepName} pendante, file GATT bloquée` : e.reason;
          this.log('connect.attempt',
            `tentative ${attempt}/${attempts} abandonnée : ${reason}`);
          await this.abandonAttempt();
          if (gen !== this.generation) return;
          if (attempt === attempts) {
            await this.teardown(gen, true);
            this.forceReselect = true;
            this.log('device', 'prochaine connexion : retour au sélecteur d’appareil');
            this.statusDetail = null;
            this.fail(`Connexion impossible après ${attempts} tentatives (stratégies variées) : `
              + 'la VMI/Chrome refuse l’activation des notifications. Attends une minute '
              + 'pour laisser la VMI se stabiliser, ferme VMI+ et les autres onglets VMI, puis réessaie.');
            return;
          }
          const delay = attempt >= 2 ? this.timeouts.retryLongDelayMs : this.timeouts.retryDelayMs;
          this.statusDetail = `Échec tentative ${attempt}/${attempts} — attente de stabilisation `
            + `${Math.round(delay / 1000)} s avant la tentative ${attempt + 1} (autre stratégie)…`;
          this.setStatus('retrying');
          this.log('connect.retry', `attente de stabilisation ${delay} ms avant tentative ${attempt + 1}/${attempts}`);
          await sleep(delay);
          if (gen !== this.generation) return;
          continue;
        }
        if (gen !== this.generation) return;
        break;
      }

      this.statusDetail = null;
      this.connectedAt = this.now();
      this.lastValidFrameAt = this.now();
      this.setStatus(this.degradedReasons.length > 0 ? 'degraded' : 'connected');
      this.log('session', this.degradedReasons.length > 0 ? 'connecté en mode dégradé' : 'connecté');
      this.startPolling(gen);
    } catch (e) {
      if (gen !== this.generation) return;
      this.log('connect', `échec : ${errorMessage(e)}`, { errorName: errorName(e) });
      // Ferme proprement le GATT éventuellement ouvert avant de libérer le verrou.
      if (this.device?.gatt?.connected) await this.disconnectInternal(gen, errorMessage(e));
      else { await this.teardown(gen, true); this.fail(errorMessage(e)); }
    }
  }

  /** Une tentative complète : GATT, découverte, notifications (stratégie variée). */
  private async setupAttempt(device: BleDevice, strategy: AttemptStrategy): Promise<void> {
    this.setStatus('connecting');
    const server = await this.step('gatt.connect', this.timeouts.gattConnectMs, () => device.gatt!.connect());

    if (strategy.settleAfterConnect && this.timeouts.settleAfterConnectMs > 0) {
      // Laisse retomber les notifications spontanées éventuelles de la VMI
      // avant toute opération sur caractéristique (file GATT Chrome).
      this.log('connect.settle', `stabilisation ${this.timeouts.settleAfterConnectMs} ms après connexion, avant découverte`);
      await sleep(this.timeouts.settleAfterConnectMs);
    }

    this.setStatus('discovering');
    try {
      let commandService: BleService | null | undefined; let telemetryService: BleService | null | undefined;
      if (strategy.fullDiscovery && server.getPrimaryServices) {
        // Rafraîchit le cache GATT de Chrome après un NotFoundError.
        const services = await this.step('discovery.full', this.timeouts.discoveryMs,
          () => server.getPrimaryServices!());
        this.log('discovery.full', `${services.length} service(s) : ${services.map((x) => x.uuid ?? '?').join(', ')}`);
        commandService = services.find((x) => x.uuid?.toLowerCase() === SERVICE_COMMAND);
        telemetryService = services.find((x) => x.uuid?.toLowerCase() === SERVICE_TELEMETRY);
        if (!commandService || !telemetryService) {
          throw Object.assign(new Error('Services VMI absents de la découverte complète.'), { name: 'NotFoundError' });
        }
      } else {
        // Ordre entrelacé service→caractéristique, celui de la session
        // réussie du 2026-12-12 18:55 et de Vmi2.
        commandService = await this.step('service.command', this.timeouts.discoveryMs,
          () => server.getPrimaryService(SERVICE_COMMAND));
        this.commandChar = await this.step('characteristic.command', this.timeouts.discoveryMs,
          () => commandService!.getCharacteristic(CHAR_COMMAND));
        telemetryService = await this.step('service.telemetry', this.timeouts.discoveryMs,
          () => server.getPrimaryService(SERVICE_TELEMETRY));
        this.telemetryChar = await this.step('characteristic.telemetry', this.timeouts.discoveryMs,
          () => telemetryService!.getCharacteristic(CHAR_TELEMETRY));
        commandService = null; telemetryService = null;
      }
      if (commandService && telemetryService) {
        this.commandChar = await this.step('characteristic.command', this.timeouts.discoveryMs,
          () => commandService!.getCharacteristic(CHAR_COMMAND));
        this.telemetryChar = await this.step('characteristic.telemetry', this.timeouts.discoveryMs,
          () => telemetryService!.getCharacteristic(CHAR_TELEMETRY));
      }
    } catch (e) {
      if (errorName(e) === 'NotFoundError') {
        throw new RetryableAttempt(`cache GATT incohérent (${errorMessage(e)})`, e instanceof Error ? e : new Error(String(e)));
      }
      throw e;
    }

    this.commandChar!.addEventListener('characteristicvaluechanged', this.onNotification);
    this.telemetryChar!.addEventListener('characteristicvaluechanged', this.onNotification);

    if (strategy.preNotificationDelay && this.timeouts.preNotificationDelayMs > 0) {
      this.log('notifications.stabilisation', `attente ${this.timeouts.preNotificationDelayMs} ms avant activation`);
      await sleep(this.timeouts.preNotificationDelayMs);
    }

    this.setStatus('enabling-notifications');
    const telemetry = () => this.enableNotifications(this.telemetryChar!, 'notifications.telemetry',
      this.timeouts.telemetryNotificationsMs,
      'Notifications télémétrie indisponibles : données via polling commande uniquement.',
      );
    const command = () => this.enableNotifications(this.commandChar!, 'notifications.command',
      this.timeouts.commandNotificationsMs,
      'Notifications commande indisponibles : réponses possiblement absentes.',
      );
    // Rejet franc = dégradé viable ; timeout (promesse pendante) =
    // NotificationTimeout, tentative abandonnée puis autre stratégie.
    if (strategy.commandFirst) { await command(); await telemetry(); }
    else { await telemetry(); await command(); }
  }

  private async waitPostDisconnectCooldown(gen: number): Promise<void> {
    if (this.lastDisconnectedAt === null) return;
    const remaining = this.timeouts.postDisconnectCooldownMs - (this.now() - this.lastDisconnectedAt);
    if (remaining <= 0) return;
    this.statusDetail = `Attente de stabilisation… ${Math.ceil(remaining / 1000)} s`;
    this.setStatus('retrying');
    this.log('connect.cooldown', `stabilisation après déconnexion : attente ${remaining} ms`);
    await sleep(remaining);
    this.statusDetail = null;
    void gen;
  }

  /**
   * Abandonne la tentative en cours : déconnexion GATT (confirmée ou timeout),
   * nettoyage des caractéristiques, mais appareil et verrou conservés pour
   * réessayer sans rouvrir le sélecteur.
   */
  private async abandonAttempt(): Promise<void> {
    this.commandChar?.removeEventListener('characteristicvaluechanged', this.onNotification);
    this.telemetryChar?.removeEventListener('characteristicvaluechanged', this.onNotification);
    this.commandChar = null;
    this.telemetryChar = null;
    const confirmed = await this.disconnectGatt();
    this.lastDisconnectedAt = this.now();
    this.log('connect.abandon', confirmed ? 'liaison fermée, prêt à réessayer' : 'fermeture non confirmée, réessai quand même');
  }

  /** Ferme le GATT et attend la confirmation (événement ou état), borné. */
  private async disconnectGatt(): Promise<boolean> {
    const device = this.device;
    if (!device?.gatt?.connected) return true;
    const started = this.now();
    const confirmed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { this.disconnectWaiter = null; resolve(!device.gatt?.connected); },
        this.timeouts.disconnectMs);
      this.disconnectWaiter = () => { clearTimeout(timer); resolve(true); };
      try { device.gatt?.disconnect(); } catch { /* confirmation par état */ }
      if (!device.gatt?.connected) { clearTimeout(timer); this.disconnectWaiter = null; resolve(true); }
    });
    this.log('disconnect', confirmed ? 'confirmée' : 'NON confirmée', { durationMs: this.now() - started });
    return confirmed;
  }

  private async enableNotifications(
    char: BleCharacteristic, stepName: string, ms: number, degradedReason: string,
  ): Promise<void> {
    const started = this.now();
    this.log(stepName, `début (notify=${String(char.properties?.notify === true)})`);
    try {
      await withTimeout(char.startNotifications(), ms, stepName);
      this.log(stepName, 'ok', { durationMs: this.now() - started });
    } catch (e) {
      if (e instanceof StepTimeout) {
        this.log(stepName, `pendante après ${ms} ms : tentative à abandonner`,
          { durationMs: this.now() - started, errorName: errorName(e) });
        throw new NotificationTimeout(stepName, e);
      }
      // Rejet franc : la promesse est résolue, la file GATT reste libre,
      // le mode dégradé par polling est réellement viable.
      this.log(stepName, `dégradé : ${errorMessage(e)}`,
        { durationMs: this.now() - started, errorName: errorName(e) });
      this.degradedReasons = [...this.degradedReasons, degradedReason];
      this.emit();
    }
  }

  private acquireLock(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; this.log('lock', 'délai dépassé, refus fail-closed'); resolve(false); }
      }, this.timeouts.lockMs);
      void this.locks!.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
        clearTimeout(timer);
        if (!lock) {
          if (!settled) { settled = true; this.log('lock', 'refusé : autre onglet détenteur'); resolve(false); }
          return;
        }
        this.log('lock', 'acquis');
        if (!settled) { settled = true; resolve(true); }
        // Conserve le verrou jusqu’à libération explicite (déconnexion confirmée).
        await new Promise<void>((release) => { this.releaseLock = release; });
        this.log('lock', 'libéré');
      }).catch((e: unknown) => {
        clearTimeout(timer);
        if (!settled) { settled = true; this.log('lock', `erreur : ${errorMessage(e)}`, { errorName: errorName(e) }); resolve(false); }
      });
    });
  }

  private onNotification = (event: BleValueEvent): void => {
    const value = event.target.value;
    if (!value) return;
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const decoded = decodeNotification(bytes);
    if (!decoded) return;
    if (decoded.kind === 'state' || decoded.kind === 'room' || decoded.kind === 'probes') {
      this.lastValidFrameAt = this.now();
      this.data = { ...this.data, [decoded.kind]: decoded, updatedAt: this.now() };
      this.emit();
    }
    const waiter = this.waiters.get(decoded.kind);
    if (waiter) {
      this.waiters.delete(decoded.kind);
      waiter(decoded);
    }
  };

  private onGattDisconnected = (): void => {
    this.log('gatt', 'événement gattserverdisconnected');
    if (this.disconnectWaiter) {
      const waiter = this.disconnectWaiter;
      this.disconnectWaiter = null;
      waiter();
      return;
    }
    if (this.status === 'connected' || this.status === 'degraded') {
      // Perte de liaison : aucune reconnexion automatique.
      this.lastDisconnectedAt = this.now();
      const gen = ++this.generation;
      void this.teardown(gen, true).then(() => {
        this.fail('Liaison Bluetooth perdue. Reconnexion manuelle requise.');
      });
    }
  };

  private startPolling(gen: number): void {
    const tick = (): void => { void this.poll(gen); };
    tick();
    this.pollTimer = setInterval(tick, this.timeouts.pollIntervalMs);
  }

  private async poll(gen: number): Promise<void> {
    if (this.polling || gen !== this.generation) return;
    if (this.status !== 'connected' && this.status !== 'degraded') return;
    // Watchdog : des données sont attendues puisque le polling est actif.
    if (this.now() - this.lastValidFrameAt > this.timeouts.watchdogMs) {
      this.log('watchdog', `aucune trame valide depuis ${Math.round((this.now() - this.lastValidFrameAt) / 1000)} s : fermeture`);
      await this.disconnectInternal(gen, 'Aucune donnée reçue de la VMI (watchdog). Reconnexion manuelle requise.');
      return;
    }
    this.polling = true;
    try {
      for (const { register, kind } of POLL_REGISTERS) {
        if (gen !== this.generation || !this.commandChar) break;
        const responded = await this.writeAndWait(register, 0, kind);
        if (!responded) {
          this.log('poll', `pas de réponse ${kind} (registre ${register})`);
          break;
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private async writeAndWait(register: number, value: number, kind: string): Promise<boolean> {
    const char = this.commandChar;
    if (!char) return false;
    const response = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { this.waiters.delete(kind); resolve(false); }, this.timeouts.responseMs);
      this.waiters.set(kind, () => { clearTimeout(timer); resolve(true); });
    });
    try {
      const frame = commandFrame(register, value);
      const write = char.writeValueWithResponse?.bind(char)
        ?? char.writeValue?.bind(char)
        ?? char.writeValueWithoutResponse?.bind(char);
      if (!write) throw new Error('Caractéristique commande non inscriptible.');
      await withTimeout(write(frame), this.timeouts.writeMs, 'gatt.write');
    } catch (e) {
      this.waiters.delete(kind);
      this.log('gatt.write', `échec registre ${register} : ${errorMessage(e)}`, { errorName: errorName(e) });
      return false;
    }
    return response;
  }

  /** Déconnexion manuelle, confirmée avant libération du verrou. */
  async disconnect(): Promise<void> {
    if (this.status === 'idle' || this.status === 'disconnecting') return;
    const gen = ++this.generation;
    await this.disconnectInternal(gen, null);
  }

  private async disconnectInternal(gen: number, error: string | null): Promise<void> {
    this.setStatus('disconnecting');
    // Pas de stopNotifications() : simple gatt.disconnect() comme Vmi2
    // (l’arrêt explicite est un suspect dans l’échec de reconnexion).
    this.log('disconnect', 'fermeture directe sans stopNotifications (comme Vmi2)');
    const confirmed = await this.disconnectGatt();
    if (confirmed) this.lastDisconnectedAt = this.now();
    await this.teardown(gen, confirmed);
    if (error) this.fail(error);
    else if (!confirmed) this.fail('Déconnexion GATT non confirmée : verrou conservé, réessaie la déconnexion.');
    else {
      this.lastError = null;
      this.setStatus('idle');
    }
  }

  private async teardown(gen: number, confirmed: boolean): Promise<void> {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.waiters.clear();
    this.commandChar?.removeEventListener('characteristicvaluechanged', this.onNotification);
    this.telemetryChar?.removeEventListener('characteristicvaluechanged', this.onNotification);
    this.commandChar = null;
    this.telemetryChar = null;
    this.connectedAt = null;
    if (confirmed || !this.device?.gatt?.connected) {
      // knownDevice et son écouteur sont conservés pour reconnecter sans sélecteur.
      this.device = null;
      if (this.releaseLock) { const release = this.releaseLock; this.releaseLock = null; release(); }
    }
    void gen;
  }

  private fail(message: string): void {
    this.lastError = message;
    this.setStatus('error');
  }
}
