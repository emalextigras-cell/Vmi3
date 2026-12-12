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
  /** Timeout d’abonnement d’une caractéristique annexe (notify/indicate hors canaux données). */
  extraNotificationsMs: 8_000,
  /** Lecture diagnostique du CCCD (0x2902) avant abonnement, bornée. */
  cccdReadMs: 2_000,
  /** Plafond par canal pour stopNotifications() à la déconnexion volontaire. */
  stopNotificationsMs: 500,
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
 *
 * Régression Chromium ~157/158 (2026-12-12, toutes les variantes d’Alexis
 * touchées alors qu’avant ça se connectait normalement) : une notification
 * spontanée sur une caractéristique à laquelle la page n’est pas abonnée
 * ferait échouer la dispatch GATT et bloquerait la file par appareil ;
 * l’écriture CCCD de startNotifications() n’est alors jamais acquittée et
 * pend indéfiniment, alors que la VMI est saine (VMI+ native OK, découverte
 * GATT OK, toute opération caractéristique pend après la première session).
 * Contournement : énumérer TOUTES les caractéristiques des deux services,
 * attacher un écouteur à chacune dès la découverte (aucune notification
 * « sans wrapper »), puis s’abonner à toutes les notify/indicate.
 * Itération 6 (2026-12-12 20:27 : 3 sessions réussies d’affilée avec
 * l’énumération/écouteurs, puis blocage revenu) : stopNotifications()
 * plafonné (500 ms/canal) réintroduit à la déconnexion volontaire pour
 * tester l’hypothèse d’un état CCCD persistant côté VMI/Chrome
 * (notifications restées activées, réécriture CCCD pendante), dans la
 * combinaison actuelle. Lecture diagnostique du CCCD avant abonnement
 * pour savoir s’il est déjà à 1 quand ça pend.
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
  /** Caractéristiques annexes notify/indicate, abonnées par contournement Chromium. */
  private extraChars: { char: BleCharacteristic; label: string; count: number }[] = [];
  /** Toutes les caractéristiques avec écouteur attaché, pour nettoyage. */
  private listenedChars: BleCharacteristic[] = [];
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
  /** Sessions réussies depuis l’ouverture de la page (quota/temporisation ?). */
  private successfulSessions = 0;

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
              + 'la VMI/Chrome refuse l’activation des notifications. '
              + (this.successfulSessions >= 1
                ? `${this.successfulSessions} session(s) réussie(s) avant ce blocage : `
                  + 'attends quelques minutes avant de réessayer plutôt que d’enchaîner les tentatives, '
                : 'Attends une minute pour laisser la VMI se stabiliser, ')
              + 'ferme VMI+ et les autres onglets VMI, puis réessaie.');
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
      this.successfulSessions++;
      this.log('session', `${this.degradedReasons.length > 0 ? 'connecté en mode dégradé' : 'connecté'}`
        + ` — session réussie n°${this.successfulSessions} dans cette page`);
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
    this.extraChars = [];
    this.listenedChars = [];
    this.setStatus('connecting');
    const server = await this.step('gatt.connect', this.timeouts.gattConnectMs, () => device.gatt!.connect());

    if (strategy.settleAfterConnect && this.timeouts.settleAfterConnectMs > 0) {
      // Laisse retomber les notifications spontanées éventuelles de la VMI
      // avant toute opération sur caractéristique (file GATT Chrome).
      this.log('connect.settle', `stabilisation ${this.timeouts.settleAfterConnectMs} ms après connexion, avant découverte`);
      await sleep(this.timeouts.settleAfterConnectMs);
    }

    this.setStatus('discovering');
    let commandService: BleService; let telemetryService: BleService;
    try {
      if (strategy.fullDiscovery && server.getPrimaryServices) {
        // Rafraîchit le cache GATT de Chrome après un NotFoundError.
        const services = await this.step('discovery.full', this.timeouts.discoveryMs,
          () => server.getPrimaryServices!());
        this.log('discovery.full', `${services.length} service(s) : ${services.map((x) => x.uuid ?? '?').join(', ')}`);
        const foundCommand = services.find((x) => x.uuid?.toLowerCase() === SERVICE_COMMAND);
        const foundTelemetry = services.find((x) => x.uuid?.toLowerCase() === SERVICE_TELEMETRY);
        if (!foundCommand || !foundTelemetry) {
          throw Object.assign(new Error('Services VMI absents de la découverte complète.'), { name: 'NotFoundError' });
        }
        commandService = foundCommand; telemetryService = foundTelemetry;
      } else {
        // Ordre entrelacé service→caractéristique, celui de la session
        // réussie du 2026-12-12 18:55 et de Vmi2, étendu à l’énumération
        // complète de chaque service (contournement régression Chromium).
        commandService = await this.step('service.command', this.timeouts.discoveryMs,
          () => server.getPrimaryService(SERVICE_COMMAND));
        telemetryService = await this.step('service.telemetry', this.timeouts.discoveryMs,
          () => server.getPrimaryService(SERVICE_TELEMETRY));
      }
      const commandChars = await this.enumerateCharacteristics(commandService, 'commande');
      const telemetryChars = await this.enumerateCharacteristics(telemetryService, 'télémétrie');
      this.commandChar = await this.pickCharacteristic(commandService, commandChars, CHAR_COMMAND, 'characteristic.command');
      this.telemetryChar = await this.pickCharacteristic(telemetryService, telemetryChars, CHAR_TELEMETRY, 'characteristic.telemetry');
      this.inventoryCharacteristics('commande', commandChars, CHAR_COMMAND);
      this.inventoryCharacteristics('télémétrie', telemetryChars, CHAR_TELEMETRY);
    } catch (e) {
      if (errorName(e) === 'NotFoundError') {
        throw new RetryableAttempt(`cache GATT incohérent (${errorMessage(e)})`, e instanceof Error ? e : new Error(String(e)));
      }
      throw e;
    }

    // Écouteurs attachés à TOUTES les caractéristiques notify/indicate dès
    // la découverte, AVANT tout startNotifications : aucune notification
    // spontanée ne doit arriver « sans wrapper » (régression Chromium).
    this.commandChar!.addEventListener('characteristicvaluechanged', this.onNotification);
    this.telemetryChar!.addEventListener('characteristicvaluechanged', this.onNotification);
    this.listenedChars = [this.commandChar!, this.telemetryChar!];
    for (const extra of this.extraChars) {
      extra.char.addEventListener('characteristicvaluechanged', this.onExtraNotification);
      this.listenedChars.push(extra.char);
    }
    this.log('characteristics.listeners',
      `écouteurs attachés à ${this.listenedChars.length} caractéristique(s) avant tout abonnement`);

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
    // Abonnement à TOUTES les notify/indicate : annexes d’abord, pour que
    // plus aucune notification spontanée ne puisse bloquer la file GATT
    // pendant l’activation des canaux données. Ordre journalisé.
    // Diagnostic CCCD avant tout abonnement : si la lecture pend, la file
    // GATT est déjà bloquée, abandonner sans enchaîner startNotifications.
    await this.readCccd(this.telemetryChar!, 'cccd.telemetry');
    await this.readCccd(this.commandChar!, 'cccd.command');
    const mainOrder = strategy.commandFirst ? ['commande', 'télémétrie'] : ['télémétrie', 'commande'];
    this.log('notifications.order',
      `ordre d’abonnement : ${[...this.extraChars.map((x) => x.label), ...mainOrder].join(' → ')}`);
    for (const extra of this.extraChars) {
      await this.enableNotifications(extra.char, `notifications.extra.${extra.label}`,
        this.timeouts.extraNotificationsMs, null);
    }
    // Rejet franc = dégradé viable ; timeout (promesse pendante) =
    // NotificationTimeout, tentative abandonnée puis autre stratégie.
    if (strategy.commandFirst) { await command(); await telemetry(); }
    else { await telemetry(); await command(); }
  }

  /** Énumère toutes les caractéristiques d’un service (repli : canal connu seul). */
  private async enumerateCharacteristics(service: BleService, label: string): Promise<BleCharacteristic[]> {
    if (!service.getCharacteristics) {
      this.log(`characteristics.${label}`, 'getCharacteristics indisponible : canal connu seul');
      return [];
    }
    const chars = await this.step(`characteristics.${label}`, this.timeouts.discoveryMs,
      () => service.getCharacteristics!());
    this.log(`characteristics.${label}`, `${chars.length} caractéristique(s) énumérée(s)`);
    return chars;
  }

  private async pickCharacteristic(
    service: BleService, chars: BleCharacteristic[], uuid: string, stepName: string,
  ): Promise<BleCharacteristic> {
    const found = chars.find((c) => c.uuid?.toLowerCase() === uuid);
    if (found) {
      this.log(stepName, `trouvée dans l’énumération : ${uuid}`);
      return found;
    }
    return this.step(stepName, this.timeouts.discoveryMs, () => service.getCharacteristic(uuid));
  }

  /**
   * Inventaire diagnostic + collecte des annexes notify/indicate.
   * Une ligne par caractéristique : UUID complet et propriétés.
   */
  private inventoryCharacteristics(serviceLabel: string, chars: BleCharacteristic[], mainUuid: string): void {
    for (const char of chars) {
      const props = char.properties ?? {};
      const flags = [
        props.notify ? 'notify' : null,
        props.indicate ? 'indicate' : null,
        props.read ? 'read' : null,
        props.write ? 'write' : null,
        props.writeWithoutResponse ? 'writeWithoutResponse' : null,
      ].filter(Boolean).join(',') || 'aucune';
      const isMain = char.uuid?.toLowerCase() === mainUuid;
      this.log('characteristics.inventory',
        `${serviceLabel} ${char.uuid ?? '?'} [${flags}]${isMain ? ' (canal données)' : ''}`);
      if (!isMain && (props.notify || props.indicate)) {
        const short = (char.uuid ?? 'inconnue').slice(0, 8);
        this.extraChars.push({ char, label: `${serviceLabel}-${short}`, count: 0 });
      }
    }
  }

  /** Notification annexe : comptée, journalisée, ignorée proprement. */
  private onExtraNotification = (event: BleValueEvent): void => {
    const extra = this.extraChars.find((x) => x.char === event.target);
    if (!extra) return;
    extra.count++;
    if (extra.count <= 5 || extra.count % 50 === 0) {
      this.log('notifications.extra',
        `notification spontanée ${extra.label} n°${extra.count} ignorée (${event.target.value?.byteLength ?? 0} octets)`);
    }
  };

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
    this.detachCharacteristicListeners();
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

  private detachCharacteristicListeners(): void {
    for (const char of this.listenedChars) {
      char.removeEventListener('characteristicvaluechanged', this.onNotification);
      char.removeEventListener('characteristicvaluechanged', this.onExtraNotification);
    }
    this.listenedChars = [];
    this.extraChars = [];
  }

  /**
   * Lecture diagnostique du descripteur CCCD (0x2902) : valeur journalisée
   * (bit0=notify, bit1=indicate), erreur journalisée et ignorée, mais
   * lecture pendante = file GATT bloquée -> abandon borné de la tentative.
   */
  private async readCccd(char: BleCharacteristic, stepName: string): Promise<void> {
    if (!char.getDescriptor) {
      this.log(stepName, 'getDescriptor indisponible');
      return;
    }
    const started = this.now();
    try {
      const value = await withTimeout(
        char.getDescriptor(0x2902).then((d) => d.readValue()),
        this.timeouts.cccdReadMs, stepName);
      const raw = value.byteLength >= 2 ? value.getUint16(0, true)
        : value.byteLength === 1 ? value.getUint8(0) : 0;
      this.log(stepName,
        `CCCD=0x${raw.toString(16).padStart(4, '0')} (notify=${raw & 1 ? 'oui' : 'non'}, indicate=${raw & 2 ? 'oui' : 'non'})`,
        { durationMs: this.now() - started });
    } catch (e) {
      if (e instanceof StepTimeout) {
        this.log(stepName, `lecture CCCD pendante après ${this.timeouts.cccdReadMs} ms : tentative à abandonner`,
          { durationMs: this.now() - started, errorName: errorName(e) });
        throw new NotificationTimeout(stepName, e);
      }
      this.log(stepName, `lecture CCCD en échec, ignorée : ${errorMessage(e)}`,
        { durationMs: this.now() - started, errorName: errorName(e) });
    }
  }

  /**
   * stopNotifications() plafonné par canal à la déconnexion volontaire
   * (hypothèse CCCD persistant) : erreurs/timeouts journalisés et ignorés,
   * la fermeture GATT suit dans tous les cas.
   */
  private async stopNotificationsCapped(): Promise<void> {
    const channels: [BleCharacteristic | null, string][] = [
      [this.telemetryChar, 'notifications.stop.telemetry'],
      [this.commandChar, 'notifications.stop.command'],
    ];
    for (const [char, stepName] of channels) {
      if (!char?.stopNotifications) {
        this.log(stepName, 'stopNotifications indisponible');
        continue;
      }
      const started = this.now();
      try {
        await withTimeout(char.stopNotifications(), this.timeouts.stopNotificationsMs, stepName);
        this.log(stepName, 'ok', { durationMs: this.now() - started });
      } catch (e) {
        this.log(stepName, `ignoré : ${errorMessage(e)}`,
          { durationMs: this.now() - started, errorName: errorName(e) });
      }
    }
  }

  private async enableNotifications(
    char: BleCharacteristic, stepName: string, ms: number, degradedReason: string | null,
  ): Promise<void> {
    const started = this.now();
    this.log(stepName, `début (notify=${String(char.properties?.notify === true)}, indicate=${String(char.properties?.indicate === true)})`);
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
      // le mode dégradé par polling est réellement viable. Pour une
      // caractéristique annexe, le rejet est simplement ignoré.
      if (degradedReason === null) {
        this.log(stepName, `rejetée, ignorée : ${errorMessage(e)}`,
          { durationMs: this.now() - started, errorName: errorName(e) });
        return;
      }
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
    if (error === null) {
      // Déconnexion volontaire : désabonnement CCCD plafonné puis fermeture
      // (itération 6, hypothèse CCCD persistant). Sur erreur/watchdog, la
      // file peut être bloquée : fermeture directe.
      this.log('disconnect', 'stopNotifications plafonné puis fermeture GATT');
      await this.stopNotificationsCapped();
    } else {
      this.log('disconnect', 'fermeture directe (erreur, pas de stopNotifications)');
    }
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
    this.detachCharacteristicListeners();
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
