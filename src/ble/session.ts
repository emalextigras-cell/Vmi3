import {
  CHAR_COMMAND, CHAR_TELEMETRY, POLL_REGISTERS, SERVICE_COMMAND, SERVICE_TELEMETRY,
  commandFrame, decodeNotification, timeFrame, type VmiNotification,
} from '../protocol/vmi';
import { HISTORY_REGISTERS, HistoryAssembler } from '../protocol/history';
import {
  baselineKeys, loadHistory, mergeHistoryRows, parseHistoryRow, saveHistory,
  type HistoryRow, type HistoryStore, type StorageLike,
} from '../domain/history';
import type {
  BleCharacteristic, BleDevice, BleServer, BleService, BleValueEvent, BluetoothLike, DiagnosticEntry,
  HistorySnapshot, LiveData, LockManagerLike, SessionSnapshot, SessionStatus,
} from './types';
import { ScreenWakeLock, type VisibilityLike, type WakeLockLike } from './wake-lock';

export interface SessionDeps {
  bluetooth?: BluetoothLike | null;
  locks?: LockManagerLike | null;
  now?: () => number;
  timeouts?: Partial<typeof DEFAULT_TIMEOUTS>;
  /** Stockage local de l'historique (localStorage par défaut, injectable). */
  storage?: StorageLike | null;
  /** Screen Wake Lock (navigator.wakeLock par défaut, injectable, null = absent). */
  wakeLock?: WakeLockLike | null;
  /** Source visibilitychange (document par défaut, injectable, null = absente). */
  visibility?: VisibilityLike | null;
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
  /** Plafond par canal pour stopNotifications() à la déconnexion volontaire. */
  stopNotificationsMs: 500,
  /** Attente bornée de l'ack 0x23 après mise à l'heure (non bloquante). */
  clockAckMs: 3_000,
  /** Inactivité historique avant fin de transfert (Vmi2 : 20 s). */
  historyInactivityMs: 20_000,
  /** Sans nouvelle ligne utile : fin même si des fragments invalides arrivent. */
  historyNoLineMs: 90_000,
  /** Borne absolue d'un transfert (arrière-plan Android compris). */
  historyMaxMs: 12 * 60_000,
  /** Silence requis avant un transfert (drainage du flood précédent). */
  historyDrainSilenceMs: 1_500,
  historyDrainMaxMs: 20_000,
  /** Échec rapide si aucune ligne assemblée après le début du flood. */
  historyFirstLineMs: 30_000,
  /** Attente des réponses 0x50/0x04 pendant la séquence historique. */
  historyResponseMs: 5_000,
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
  skipNotifications: boolean;
  fullDiscovery: boolean;
  preNotificationDelay: boolean;
  settleAfterConnect: boolean;
}

/**
 * Stratégies variées par tentative (cas réel 2026-12-12 19:05 : répéter la
 * même séquence a échoué 2 fois, puis cache GATT incohérent NotFoundError).
 */
function strategyFor(attempt: number, native = false): AttemptStrategy {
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
 * combinaison actuelle. (Lecture diagnostique du CCCD retirée le
 * 2026-12-12 20:38 : elle pendait elle-même dans l’état bloqué, sans
 * livrer l’info — un point de pendaison de plus, rien d’autre.)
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
  private clockSynced: boolean | null = null;
  private readonly storage: StorageLike | null | undefined;
  private historyStore: HistoryStore;
  private history: Omit<HistorySnapshot, 'store'> = {
    status: 'idle', announced: null, receivedRows: 0, newRows: 0,
    fragments: 0, gaps: 0, invalidFrames: 0, message: null,
  };
  private historyAssembler: HistoryAssembler | null = null;
  private historyRows: HistoryRow[] = [];
  private historyBaseline = new Set<string>();
  private historyKnownStreak = 0;
  private historyInactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private historyNoLineTimer: ReturnType<typeof setTimeout> | null = null;
  private historyMaxTimer: ReturnType<typeof setTimeout> | null = null;
  private historyFirstLineTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHistoryFrameAt = 0;
  private residualHistoryFragments = 0;
  private historyFinish: ((reason: string) => void) | null = null;
  /** Écran maintenu allumé dès la connexion, libéré fin de transfert/déconnexion. */
  private readonly wakeLock: ScreenWakeLock;

  constructor(deps: SessionDeps = {}) {
    this.bluetooth = deps.bluetooth === null ? undefined : deps.bluetooth
      ?? (typeof navigator !== 'undefined'
        ? (navigator as Navigator & { bluetooth?: BluetoothLike }).bluetooth
        : undefined);
    this.locks = deps.locks === null ? undefined : deps.locks
      ?? (typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManagerLike }).locks : undefined);
    this.now = deps.now ?? Date.now;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts };
    this.storage = deps.storage;
    this.historyStore = loadHistory(deps.storage);
    const wakeLockApi = deps.wakeLock === null ? undefined : deps.wakeLock
      ?? (typeof navigator !== 'undefined'
        ? (navigator as Navigator & { wakeLock?: WakeLockLike }).wakeLock
        : undefined);
    const visibility = deps.visibility === null ? undefined : deps.visibility
      ?? (typeof document !== 'undefined' ? document : undefined);
    this.wakeLock = new ScreenWakeLock(wakeLockApi, visibility, (_held, event, detail) => {
      const messages = {
        acquired: 'verrou d’écran tenu (écran maintenu allumé pendant la session/transfert)',
        released: 'verrou d’écran libéré',
        'released-by-system': 'verrou d’écran libéré par le système (page masquée) : ré-acquisition au retour visible si session/transfert en cours',
        refused: `verrou d’écran refusé (${detail ?? 'Error'}) : transfert sans maintien d’écran, échec silencieux`,
        unsupported: 'verrou d’écran non supporté par ce navigateur : transfert sans maintien d’écran, échec silencieux',
      } as const;
      this.log('wake-lock', messages[event]);
    });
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
      clockSynced: this.clockSynced,
      wakeLockHeld: this.wakeLock.held,
      wakeLockSupported: this.wakeLock.supported,
      history: { ...this.history, store: this.historyStore },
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
        const strategy = strategyFor(attempt, this.bluetooth?.native === true);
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
              + 'la VMI/Chrome refuse la connexion (dernière cause : ' + reason + '). '
              + (this.successfulSessions >= 1
                ? `${this.successfulSessions} session(s) réussie(s) avant ce blocage : `
                  + 'attends quelques minutes avant de réessayer plutôt que d’enchaîner les tentatives, '
                : 'Attends une minute pour laisser la VMI se stabiliser, ')
              + 'ferme VMI+ et les autres onglets VMI, puis réessaie.');
            return;
          }
          // En natif, pas d'attente longue de stabilisation Chrome : réessai court.
          const delay = this.bluetooth?.native === true || attempt < 2
            ? this.timeouts.retryDelayMs : this.timeouts.retryLongDelayMs;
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
      // Écran maintenu allumé dès la connexion (transfert d'historique de
      // plusieurs minutes sans acquittement : un écran éteint peut faire
      // suspendre la page). Échec silencieux si refusé/non supporté.
      this.wakeLock.acquire();
      // Mise à l'heure comme VMI+ (capture BTSnoop : trame 0x1A après les
      // premières lectures, ack 0x23). Écriture autorisée par Alexis le
      // 2026-12-12 ; attente bornée, un ack absent ne bloque pas la session.
      await this.syncClock(gen);
      if (gen !== this.generation) return;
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
    let server: BleServer;
    try {
      server = await this.step('gatt.connect', this.timeouts.gattConnectMs, () => device.gatt!.connect());
    } catch (e) {
      // Cas réel 2026-12-12 20:38 : gatt.connect pend 15 s à la tentative 2
      // et l’échec n’était pas réessayé. Un timeout GATT est réessayable
      // dans la boucle bornée, comme un timeout de notifications.
      if (e instanceof StepTimeout) {
        throw new RetryableAttempt('gatt.connect pendante (timeout)', e);
      }
      throw e;
    }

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

    if (strategy.skipNotifications) {
      // Contournement du blocage d'activation (constat répété 12-13/12/2026 :
      // startNotifications pend, tout le reste répond). On n'active rien :
      // écouteurs posés, sonde polling — si les notifications arrivent
      // spontanément (CCCD déjà actif côté VMI), la session est viable en
      // dégradé ; sinon tentative abandonnée proprement.
      this.log('notifications.skip', 'activation sautée : sonde polling sans abonnement');
      const probe = POLL_REGISTERS[0]!;
      const responded = await this.writeAndWait(probe.register, 0, probe.kind);
      this.log('notifications.skip', responded
        ? 'données reçues sans activation : session dégradée viable'
        : 'aucune donnée sans activation : tentative abandonnée');
      if (!responded) {
        throw new RetryableAttempt('aucune donnée sans activation des notifications',
          new Error('Sonde polling sans réponse.'));
      }
      this.degradedReasons.push('Notifications non activées : données reçues spontanément (contournement du blocage d’activation).');
      return;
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
    // Si gatt.connect() est encore pendante, disconnect() la fait échouer
    // côté Chrome au lieu de laisser une liaison fantôme arriver plus tard.
    if (this.device?.gatt && !this.device.gatt.connected) {
      try { this.device.gatt.disconnect(); } catch { /* rien à fermer */ }
    }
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
    if (!decoded) {
      if (this.historyAssembler) { this.lastHistoryFrameAt = this.now(); this.onHistoryInvalid('en-tête absent'); }
      return;
    }
    if (decoded.kind === 'history') {
      this.lastHistoryFrameAt = this.now();
      if (!this.historyAssembler) this.residualHistoryFragments++;
    }
    if (decoded.kind === 'history' && this.historyAssembler) {
      if (decoded.valid) {
        const accepted = this.historyAssembler.accept(decoded);
        if (accepted) this.onHistoryFragment();
      } else {
        this.onHistoryInvalid(decoded.reason);
      }
    }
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
    // Polling suspendu pendant le transfert d'historique (mieux que VMI+,
    // dont le polling concurrent corrompt des trames dans la capture) :
    // pas d'écriture concurrente, pas de watchdog sur les données live.
    if (this.historyAssembler) return;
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
    let waiterRef: ((n: VmiNotification) => void) | null = null;
    const response = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (waiterRef && this.waiters.get(kind) === waiterRef) this.waiters.delete(kind);
        resolve(false);
      }, this.timeouts.responseMs);
      waiterRef = () => { clearTimeout(timer); resolve(true); };
      this.waiters.set(kind, waiterRef);
    });
    try {
      const frame = commandFrame(register, value);
      const write = char.writeValueWithResponse?.bind(char)
        ?? char.writeValue?.bind(char)
        ?? char.writeValueWithoutResponse?.bind(char);
      if (!write) throw new Error('Caractéristique commande non inscriptible.');
      await withTimeout(write(frame), this.timeouts.writeMs, 'gatt.write');
    } catch (e) {
      if (waiterRef && this.waiters.get(kind) === waiterRef) this.waiters.delete(kind);
      this.log('gatt.write', `échec registre ${register} : ${errorMessage(e)}`, { errorName: errorName(e) });
      return false;
    }
    return response;
  }


  /** Écrit une trame et attend une notification du type donné, borné. */
  private async writeFrameAndWait(
    frame: Uint8Array<ArrayBuffer>, kind: string, ms: number,
  ): Promise<VmiNotification | null> {
    const char = this.commandChar;
    if (!char) return null;
    let waiterRef: ((n: VmiNotification) => void) | null = null;
    const response = new Promise<VmiNotification | null>((resolve) => {
      const timer = setTimeout(() => {
        if (waiterRef && this.waiters.get(kind) === waiterRef) this.waiters.delete(kind);
        resolve(null);
      }, ms);
      waiterRef = (n) => { clearTimeout(timer); resolve(n); };
      this.waiters.set(kind, waiterRef);
    });
    try {
      const write = char.writeValueWithResponse?.bind(char)
        ?? char.writeValue?.bind(char)
        ?? char.writeValueWithoutResponse?.bind(char);
      if (!write) throw new Error('Caractéristique commande non inscriptible.');
      await withTimeout(write(frame), this.timeouts.writeMs, 'gatt.write');
    } catch (e) {
      if (waiterRef && this.waiters.get(kind) === waiterRef) this.waiters.delete(kind);
      this.log('gatt.write', `échec : ${errorMessage(e)}`, { errorName: errorName(e) });
      return null;
    }
    return response;
  }

  /**
   * Mise à l'heure de la VMI (trame 0x1A), comme VMI+ à chaque connexion.
   * Écriture signalée dans le diagnostic et l'interface ; ack 0x23 attendu
   * de façon bornée, son absence ne bloque pas la session.
   */
  private async syncClock(gen: number): Promise<void> {
    if (gen !== this.generation || !this.commandChar) return;
    const nowDate = new Date(this.now());
    this.log('clock.sync', `mise à l’heure de la VMI : ${nowDate.toLocaleString('fr-FR')} (écriture 0x1A, comme VMI+)`);
    const ack = await this.writeFrameAndWait(timeFrame(nowDate), 'ack', this.timeouts.clockAckMs);
    this.clockSynced = ack !== null;
    this.log('clock.sync', ack ? 'ack 0x23 reçu, horloge VMI synchronisée'
      : 'pas d’ack 0x23 dans le délai, session poursuivie sans confirmation');
    this.emit();
  }

  /**
   * Téléchargement de l'historique (séquence vérifiée capture VMI+ / Vmi2) :
   * 0x2C → 0x50, 0x20 → compteur annoncé, 0x22 → flood 0x30.
   * Polling suspendu pendant le transfert ; fin sur compteur atteint,
   * borne déjà connue (transfert certifié précédent), inactivité 20 s
   * ou annulation. Session longue recommandée : ne pas déconnecter.
   */
  async downloadHistory(): Promise<void> {
    if (this.status !== 'connected' && this.status !== 'degraded') {
      this.log('history', 'ignoré : non connecté');
      return;
    }
    if (this.historyAssembler) {
      this.log('history', 'ignoré : transfert déjà en cours');
      return;
    }
    const gen = this.generation;
    this.historyRows = [];
    this.historyBaseline = baselineKeys(this.historyStore);
    this.historyKnownStreak = 0;
    if (this.historyBaseline.size > 0) {
      this.log('history', `${this.historyBaseline.size} ligne(s) déjà connue(s) localement : arrêt dès recouvrement confirmé`);
    }
    this.history = {
      status: 'downloading', announced: null, receivedRows: 0, newRows: 0,
      fragments: 0, gaps: 0, invalidFrames: 0,
      message: 'Préparation du transfert… garde la session ouverte (plusieurs minutes).',
    };
    this.historyAssembler = new HistoryAssembler((line, isHeader) => {
      if (isHeader) {
        this.historyStore = { ...this.historyStore, header: line };
        this.log('history', 'en-tête CSV reçu');
        return;
      }
      const parsed = parseHistoryRow(line);
      if (!parsed) {
        this.log('history', `ligne datée invalide ignorée : ${line.slice(0, 40)}…`);
        return;
      }
      this.history.receivedRows++;
      this.armHistoryNoLine();
      if (this.historyBaseline.has(parsed.key)) {
        // Recouvrement avec l'historique local (ordre décroissant) :
        // 3 lignes connues consécutives confirment qu'on a atteint les
        // dates déjà téléchargées — arrêt, même si le transfert
        // précédent avait des lacunes (lignes partielles incluses).
        this.historyKnownStreak++;
        if (this.historyKnownStreak >= 3) {
          this.log('history', `arrêt à la date déjà connue (${parsed.date}) : `
            + `${this.historyKnownStreak} lignes consécutives déjà présentes localement`);
          this.finishHistory('date déjà connue atteinte', this.history.gaps === 0);
          return;
        }
      } else {
        this.historyKnownStreak = 0;
      }
      this.historyRows.push({ ...parsed, partial: true });
      if (this.history.announced !== null && this.history.receivedRows >= this.history.announced) {
        this.finishHistory('compteur annoncé atteint', this.history.gaps === 0);
      }
      this.emit();
    }, { knownHeader: this.historyStore.header !== null });
    this.emit();
    // Garantie au démarrage du transfert (déjà demandé à la connexion,
    // mais libéré après un transfert précédent ou par le système).
    this.wakeLock.acquire();
    this.log('history', 'démarrage : polling suspendu pendant le transfert');
    // Laisse finir un polling en cours avant les écritures du transfert.
    while (this.polling && gen === this.generation) await sleep(25);
    if (gen !== this.generation || !this.historyAssembler) return;
    // Drainage : après une annulation, la VMI continue d'émettre le flood
    // précédent ; démarrer par-dessus désynchronise séquences et en-tête
    // (cas réel : compteur non reçu, 2 400 fragments, 0 ligne). On attend
    // un silence borné avant la séquence 0x2C/0x20/0x22.
    if (this.residualHistoryFragments > 0 || this.now() - this.lastHistoryFrameAt < this.timeouts.historyDrainSilenceMs) {
      this.log('history', `drainage du flood précédent (${this.residualHistoryFragments} fragment(s) résiduel(s)) : attente de silence…`);
      const drainStart = this.now();
      while (gen === this.generation && this.historyAssembler
        && this.now() - this.lastHistoryFrameAt < this.timeouts.historyDrainSilenceMs
        && this.now() - drainStart < this.timeouts.historyDrainMaxMs) {
        await sleep(50);
      }
      this.log('history', this.now() - this.lastHistoryFrameAt >= this.timeouts.historyDrainSilenceMs
        ? 'silence obtenu, démarrage du transfert'
        : 'drainage borné atteint, démarrage malgré le flood résiduel (resynchronisation active)');
    }
    this.residualHistoryFragments = 0;
    if (gen !== this.generation || !this.historyAssembler) return;

    const done = new Promise<string>((resolve) => { this.historyFinish = resolve; });
    try {
      this.log('history.prepare', 'registre 0x2C');
      await this.writeFrameAndWait(commandFrame(HISTORY_REGISTERS.prepare, 0),
        'history-prepare', this.timeouts.historyResponseMs);
      if (!this.historyAssembler) return;
      this.log('history.count', 'registre 0x20 : demande du compteur');
      const count = await this.writeFrameAndWait(commandFrame(HISTORY_REGISTERS.count, 0),
        'history-count', this.timeouts.historyResponseMs);
      if (!this.historyAssembler) return;
      if (count?.kind === 'history-count') {
        this.history.announced = count.count;
        this.history.message = `${count.count} lignes annoncées · réception en cours…`;
        this.log('history.count', `${count.count} lignes annoncées par la VMI`);
      } else {
        this.log('history.count', 'compteur non reçu, transfert poursuivi sans total annoncé');
      }
      this.emit();
      this.log('history.start', 'registre 0x22 : début du flood 0x30');
      const started = await this.writeFrameAndWait(commandFrame(HISTORY_REGISTERS.start, 0),
        'history', 1); // pas de réponse attendue : écriture seule, flood ensuite
      void started;
      if (!this.historyAssembler) return;
      this.armHistoryInactivity();
      this.armHistoryNoLine();
      this.armHistoryMax();
      this.armHistoryFirstLine();
      const reason = await done;
      this.log('history', `transfert terminé : ${reason}`);
    } catch (e) {
      this.finishHistory(`erreur : ${errorMessage(e)}`, false);
    }
  }

  /** Efface l'historique BLE local (confirmation côté UI). */
  clearHistory(): void {
    this.historyStore = { header: null, rows: [] };
    saveHistory(this.historyStore, this.storage);
    this.log('history', 'historique local effacé par l’utilisateur');
    this.emit();
  }

  /** Restaure des lignes d'historique depuis une sauvegarde (fusion dédupliquée). */
  restoreHistoryLines(lines: string[], header: string | null): number {
    const rows = lines
      .map((line) => parseHistoryRow(line))
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .map((r) => ({ ...r, partial: false }));
    if (header && !this.historyStore.header) this.historyStore.header = header;
    const added = mergeHistoryRows(this.historyStore, rows);
    saveHistory(this.historyStore, this.storage);
    this.log('history', `restauration sauvegarde : ${added} ligne(s) ajoutée(s)`);
    this.emit();
    return added;
  }

  /** Annulation manuelle : la VMI peut continuer d'émettre, on ignore. */
  cancelHistory(): void {
    if (!this.historyAssembler) return;
    this.log('history', 'annulation demandée par l’utilisateur');
    this.finishHistory('annulé', false);
    this.history = { ...this.history, status: 'cancelled' };
    this.emit();
  }

  private armHistoryInactivity(): void {
    if (this.historyInactivityTimer) clearTimeout(this.historyInactivityTimer);
    this.historyInactivityTimer = setTimeout(() => {
      this.finishHistory(
        `inactivité ${Math.round(this.timeouts.historyInactivityMs / 1000)} s sans fragment`,
        this.history.gaps === 0 && this.history.announced !== null
          && this.history.receivedRows >= this.history.announced);
    }, this.timeouts.historyInactivityMs);
  }

  private armHistoryNoLine(): void {
    if (!this.historyAssembler) return;
    if (this.historyNoLineTimer) clearTimeout(this.historyNoLineTimer);
    this.historyNoLineTimer = setTimeout(() => {
      this.log('history', `aucune nouvelle ligne utile depuis ${Math.round(this.timeouts.historyNoLineMs / 1000)} s`
        + ` (${this.history.receivedRows}${this.history.announced !== null ? `/${this.history.announced}` : ''}) : fin du transfert, lignes conservées`);
      this.finishHistory('aucune nouvelle ligne utile', false);
    }, this.timeouts.historyNoLineMs);
  }

  private armHistoryMax(): void {
    if (this.historyMaxTimer) clearTimeout(this.historyMaxTimer);
    this.historyMaxTimer = setTimeout(() => {
      this.log('history', `durée maximale de transfert atteinte (${Math.round(this.timeouts.historyMaxMs / 60_000)} min) : fin, lignes conservées`);
      this.finishHistory('durée maximale atteinte', false);
    }, this.timeouts.historyMaxMs);
  }

  private armHistoryFirstLine(): void {
    if (this.historyFirstLineTimer) clearTimeout(this.historyFirstLineTimer);
    this.historyFirstLineTimer = setTimeout(() => {
      if (!this.historyAssembler || this.history.receivedRows > 0) return;
      const stats = this.historyAssembler.stats;
      this.log('history', `échec rapide : aucune ligne assemblée après ${Math.round(this.timeouts.historyFirstLineMs / 1000)} s`
        + ` (${stats.fragmentsAccepted} fragments, en-tête ${stats.headerSeen ? 'reçu' : 'jamais reçu'},`
        + ` ${stats.discardedLines} ligne(s) écartée(s), ${stats.invalidFrames} trame(s) invalide(s))`);
      this.finishHistory('aucune ligne assemblée (en-tête manqué ?)', false);
    }, this.timeouts.historyFirstLineMs);
  }

  private onHistoryFragment(): void {
    const stats = this.historyAssembler?.stats;
    if (!stats) return;
    this.history.fragments = stats.fragmentsAccepted;
    this.history.gaps = stats.gaps;
    this.history.invalidFrames = stats.invalidFrames;
    this.lastValidFrameAt = this.now();
    if (stats.fragmentsAccepted % 100 === 0) {
      this.log('history', `${stats.fragmentsAccepted} fragments · ${this.history.receivedRows}`
        + `${this.history.announced !== null ? `/${this.history.announced}` : ''} lignes`);
    }
    this.armHistoryInactivity();
    // Émission coalescée : ~14 fragments/s ne doivent pas re-rendre
    // toute l'UI à chaque fragment (audit performance 13/12/2026).
    if (stats.fragmentsAccepted % 25 === 0) this.emit();
  }

  private onHistoryInvalid(reason: string): void {
    if (!this.historyAssembler) return;
    this.historyAssembler.acceptInvalid();
    const stats = this.historyAssembler.stats;
    this.history.gaps = stats.gaps;
    this.history.invalidFrames = stats.invalidFrames;
    this.log('history', `trame invalide (${reason}) : ligne condamnée, transfert marqué lacunaire`);
    // Pas de réarmement : un flot de trames invalides ne doit pas
    // prolonger le transfert indéfiniment (cas réel 747/824, 120 lacunes).
    this.emit();
  }

  private finishingHistory = false;

  private finishHistory(reason: string, certified: boolean): void {
    if (!this.historyAssembler || this.finishingHistory) return;
    this.finishingHistory = true;
    try {
      this.historyAssembler.finish();
    } finally {
      this.finishingHistory = false;
    }
    const stats = this.historyAssembler.stats;
    this.historyAssembler = null;
    for (const key of ['historyInactivityTimer', 'historyNoLineTimer', 'historyMaxTimer', 'historyFirstLineTimer'] as const) {
      if (this[key]) { clearTimeout(this[key]); this[key] = null; }
    }
    const rows = this.historyRows.map((r) => ({ ...r, partial: !certified }));
    this.historyRows = [];
    const added = mergeHistoryRows(this.historyStore, rows);
    const saved = saveHistory(this.historyStore, this.storage);
    this.history = {
      ...this.history,
      status: reason === 'annulé' ? 'cancelled' : 'done',
      newRows: added,
      fragments: stats.fragmentsAccepted,
      gaps: stats.gaps,
      invalidFrames: stats.invalidFrames,
      message: `Terminé (${reason}) : ${this.history.receivedRows} lignes reçues, `
        + `${added} nouvelles, ${this.historyStore.rows.length} au total en local`
        + `${stats.gaps > 0 ? ` · ${stats.gaps} incident(s) de réception` : ''}`
        + `${this.history.announced !== null && this.history.receivedRows < this.history.announced
          ? ` · ~${this.history.announced - this.history.receivedRows} ligne(s) annoncée(s) non reçue(s)` : ''}`
        + `${saved ? '' : ' · stockage local indisponible'}.`,
    };
    this.log('history.finish', this.history.message ?? reason);
    // Reprise de session après transfert (constat 13/12/2026) : le watchdog
    // ne doit pas compter le temps du transfert, l'écran reste maintenu tant
    // que la session vit, et le polling repart immédiatement.
    this.lastValidFrameAt = this.now();
    if (this.status === 'connected' || this.status === 'degraded') {
      this.wakeLock.acquire();
      // Reprise différée : la VMI peut encore émettre des fragments
      // résiduels, un polling immédiat récolte « pas de réponse state ».
      const gen = this.generation;
      setTimeout(() => {
        if (gen === this.generation && !this.historyAssembler) void this.poll(gen);
      }, 3_000);
    } else {
      this.wakeLock.release();
    }
    const finish = this.historyFinish;
    this.historyFinish = null;
    finish?.(reason);
    this.emit();
  }

  /** Déconnexion manuelle, confirmée avant libération du verrou. */
  async disconnect(): Promise<void> {
    if (this.status === 'idle' || this.status === 'disconnecting') return;
    const gen = ++this.generation;
    await this.disconnectInternal(gen, null);
  }

  private async disconnectInternal(gen: number, error: string | null): Promise<void> {
    this.setStatus('disconnecting');
    // Toute fermeture de session établie tente le désabonnement CCCD plafonné
    // (hypothèse CCCD persistant : une session qui se ferme sans désabonner
    // bloque l'activation suivante). Plafonné : si la file est bloquée, on
    // ferme quand même après le délai.
    this.log('disconnect', 'stopNotifications plafonné puis fermeture GATT');
    await this.stopNotificationsCapped();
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
    if (this.historyAssembler) this.finishHistory('déconnexion', false);
    // Déconnexion (ou échec de connexion) sans transfert : libérer aussi.
    this.wakeLock.release();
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
