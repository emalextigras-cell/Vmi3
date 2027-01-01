import {
  CHAR_COMMAND, CHAR_TELEMETRY, POLL_REGISTERS, SERVICE_COMMAND, SERVICE_TELEMETRY,
  commandFrame, decodeNotification, timeFrame, type VmiNotification,
} from '../protocol/vmi';
import type { StorageLike } from '../domain/history';
import {
  filterLiveField, initialFieldState, resolveProbes,
  type FieldFilterState, type LiveField, type RejectedLiveValue,
} from '../domain/live';
import { HistoryTransfer, type HistoryRestoreResult } from './history-transfer';
import { COMMAND_PRIORITY, CommandChannel } from './command-channel';
import type {
  BleCharacteristic, BleDevice, BleServer, BleService, BleValueEvent, BluetoothLike, DiagnosticEntry,
  LiveData, LockManagerLike, SessionSnapshot, SessionStatus,
} from './types';
import { ScreenWakeLock, type VisibilityLike, type WakeLockLike } from './wake-lock';
import {
  NotificationTimeout, RetryableAttempt, StepTimeout, errorMessage, errorName,
  sleep, strategyFor, withTimeout, type AttemptStrategy,
} from './session-helpers';

const RESIDUAL_FLOOD_DETAIL = 'Flood historique résiduel en cours : la VMI vide son tampon, '
  + 'mesures directes en pause jusqu’à la fin du flood.';

export interface SessionDeps {
  bluetooth?: BluetoothLike | null;
  locks?: LockManagerLike | null;
  now?: () => number;
  timeouts?: Partial<typeof DEFAULT_TIMEOUTS>;
  /** Ancien stockage localStorage de l'historique (migration/secours, injectable). */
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
  /** Plafond de sécurité du drainage jusqu'au silence après un transfert
   * manuel. Le flood réel dure des minutes : aucun polling pendant ce
   * temps (la VMI ne répond pas, diagnostics 15/12/2026 builds 137-141).
   * Ce plafond ne sert qu'à ne pas geler indéfiniment si le flood ne
   * s'arrête jamais ; passé ce délai anormal, polling et watchdog
   * reprennent et l'état reste honnête tant que des fragments arrivent. */
  historyDrainSafetyMs: 10 * 60_000,
  /** Échec rapide si aucune ligne assemblée après le début du flood. */
  historyFirstLineMs: 30_000,
  /** Attente des réponses 0x50/0x04 pendant la séquence historique. */
  historyResponseMs: 5_000,
};

const LOCK_NAME = 'vmi3-ble-session';
const MAX_DIAGNOSTIC = 200;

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
  /** État du filtre anti-saut live, par champ température/humidité. */
  private liveFields: Record<LiveField, FieldFilterState> = {
    roomTemperature: initialFieldState(), roomHumidity: initialFieldState(),
    probe1Temperature: initialFieldState(), probe1Humidity: initialFieldState(),
    probe2Temperature: initialFieldState(), probe2Humidity: initialFieldState(),
  };
  private diagnostic: DiagnosticEntry[] = [];
  private connectedAt: number | null = null;
  private lastValidFrameAt = 0;
  private hiddenSince: number | null = null;
  private generation = 0;
  private releaseLock: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /** Premier polling de la session en cours (isolation historique). */
  private initialPollPromise: Promise<void> | null = null;
  private initialPollGeneration: number | null = null;
  private readonly visibility: VisibilityLike | undefined;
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
  private readonly history: HistoryTransfer;
  /**
   * Canal de commande sérialisé (audit) : toutes les écritures GATT
   * (polling, horloge, historique) passent par cette file, une à la fois.
   * Conservé d'une connexion à l'autre ; aucune commande manuelle.
   */
  private readonly commands: CommandChannel;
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
    const wakeLockApi = deps.wakeLock === null ? undefined : deps.wakeLock
      ?? (typeof navigator !== 'undefined'
        ? (navigator as Navigator & { wakeLock?: WakeLockLike }).wakeLock
        : undefined);
    const visibility = deps.visibility === null ? undefined : deps.visibility
      ?? (typeof document !== 'undefined' ? document : undefined);
    this.visibility = visibility;
    // Android/WebView bride setInterval/setTimeout page masquée : au
    // retour visible, ne pas attendre le prochain tick (potentiellement
    // très retardé) pour rafraîchir les mesures ou constater la fin
    // du drainage du flood résiduel.
    this.visibility?.addEventListener('visibilitychange', this.onVisibilityChange);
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
    this.commands = new CommandChannel({
      now: this.now,
      defaultTimeoutMs: this.timeouts.writeMs + this.timeouts.responseMs + 5_000,
      onEvent: (event) => {
        if (event.type === 'timeout' || event.type === 'wait-timeout'
          || event.type === 'cancelled' || event.type === 'superseded') {
          this.log('command', `${event.label} : ${event.type}`
            + `${event.durationMs !== null ? ` après ${event.durationMs} ms` : ''}`);
        }
      },
    });
    this.history = new HistoryTransfer({
      now: this.now,
      timeouts: this.timeouts,
      storage: deps.storage,
      log: (step, message) => this.log(step, message),
      emit: () => this.emit(),
      writeFrameAndWait: (frame, kind, ms) => this.writeFrameAndWait(frame, kind, ms, COMMAND_PRIORITY.history, `history.${kind}`),
      isConnected: () => this.status === 'connected' || this.status === 'degraded',
      generation: () => this.generation,
      isPolling: () => this.polling,
      acquireWakeLock: () => this.wakeLock.acquire(),
      releaseWakeLock: () => this.wakeLock.release(),
      markValidFrame: () => { this.lastValidFrameAt = this.now(); },
      onTransferFinished: () => {
        // Reprise différée : fragments résiduels possibles, un polling
        // immédiat récolte « pas de réponse state » (constat 13/12/2026).
        // Si le flood résiduel est actif, poll() suspend et le tick
        // périodique reprendra au silence, watchdog repoussé par les
        // fragments eux-mêmes (constat 14/12/2026).
        if (this.history.drainingResidual()) {
          this.statusDetail = RESIDUAL_FLOOD_DETAIL;
        }
        const gen = this.generation;
        setTimeout(() => {
          if (gen === this.generation && !this.history.active) void this.poll(gen);
        }, 3_000);
        // Garde-fou seulement : si le flood ne se tait jamais, ce
        // minuteur garantit la reprise polling/watchdog au plafond de
        // sécurité, sans attendre le tick périodique suivant. En usage
        // normal, le silence arrive bien avant et le tick reprend.
        setTimeout(() => {
          if (gen === this.generation && !this.history.active) void this.poll(gen);
        }, this.timeouts.historyDrainSafetyMs + 500);
      },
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
      history: this.history.snapshot(),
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
      this.clockSynced = null;
      this.initialPollPromise = null;
      this.initialPollGeneration = null;
      this.setStatus(this.degradedReasons.length > 0 ? 'degraded' : 'connected');
      this.successfulSessions++;
      this.log('session', `${this.degradedReasons.length > 0 ? 'connecté en mode dégradé' : 'connecté'}`
        + ` — session réussie n°${this.successfulSessions} dans cette page`);
      // Écran maintenu allumé pendant la session directe ; le transfert
      // manuel historique le réacquiert aussi de son côté. Échec
      // silencieux si refusé/non supporté.
      this.wakeLock.acquire();
      // MTU négocié (natif uniquement) : piste d'investigation du taux de
      // trames corrompues en transfert (audit §6), journalisé sans bloquer.
      if (this.device?.gatt?.getMtu) {
        void this.device.gatt.getMtu()
          .then((mtu) => this.log('gatt.mtu', `MTU négocié : ${mtu} octets`))
          .catch(() => { /* diagnostic optionnel */ });
      }
      // Isolation des processus : connexion = mesures directes et
      // verdict seulement. L'historique est manuel et séparé (décision
      // Alexis 15/12/2026) car son flood résiduel occupe le canal et
      // fige les flux. Premier polling borné avant mise à l'heure ;
      // la garde initialPollPromise protège aussi un clic manuel
      // historique trop précoce.
      this.log('poll.initial', 'premier polling de la session, mesures directes seulement');
      await this.startPolling(gen);
      if (gen !== this.generation) return;
      const fresh = [this.data.stateAt, this.data.roomAt, this.data.probesAt]
        .filter((at): at is number => at !== undefined && at >= (this.connectedAt ?? 0));
      this.log('poll.initial', fresh.length > 0
        ? `premier polling terminé : ${fresh.length}/3 flux reçus dans cette session`
        : 'premier polling terminé sans réponse : session poursuivie, watchdog et ticks suivants prennent le relais');
      // Mise à l'heure comme VMI+ (capture BTSnoop : trame 0x1A après les
      // premières lectures, ack 0x23). Écriture autorisée par Alexis le
      // 2026-12-12 ; attente bornée, un ack absent ne bloque pas la session.
      await this.syncClock(gen);
      if (gen !== this.generation) return;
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
      this.history.handleInvalid('en-tête absent', bytes.length);
      return;
    }
    if (decoded.kind === 'history') this.history.handleHistoryFrame(decoded, bytes.length);
    if (decoded.kind === 'state' || decoded.kind === 'room' || decoded.kind === 'probes') {
      const now = this.now();
      this.lastValidFrameAt = now;
      // Fraîcheur par flux : horodaté à la réception de la trame, même si le
      // filtre écarte une de ses valeurs (le flux, lui, est vivant).
      // Températures/humidités publiées = valeurs acceptées par le filtre
      // anti-saut ; les brutes écartées sont signalées dans data.rejected.
      // Le protocole (waiters ci-dessous) voit toujours la trame brute.
      if (decoded.kind === 'state') {
        this.data = { ...this.data, state: decoded, stateAt: now, updatedAt: now };
      } else if (decoded.kind === 'room') {
        const [temperature, humidity] = this.filterLive([
          ['roomTemperature', decoded.temperature],
          ['roomHumidity', decoded.humidity],
        ], now);
        const roomAcceptedAt = Math.min(
          this.liveFields.roomTemperature.acceptedAt ?? now,
          this.liveFields.roomHumidity.acceptedAt ?? now);
        this.data = {
          ...this.data, roomAt: now, roomAcceptedAt, updatedAt: now,
          // Rien de publiable tant qu'un champ n'a aucune valeur acceptée
          // (1re trame hors plage) : on garde l'ancien affichage.
          ...(temperature !== null && humidity !== null
            ? { room: { ...decoded, temperature, humidity } } : {}),
        };
      } else {
        // Branchement par localisation (0/1), pas par emplacement :
        // vide (0x08) ou inconnu = aucune mesure, permutation corrigée.
        const resolved = resolveProbes([
          { location: decoded.firstLocation, temperature: decoded.firstTemperature, humidity: decoded.firstHumidity },
          { location: decoded.secondLocation, temperature: decoded.secondTemperature, humidity: decoded.secondHumidity },
        ]);
        const publish = (
          probe: typeof resolved.first,
          tField: 'probe1Temperature' | 'probe2Temperature',
          hField: 'probe1Humidity' | 'probe2Humidity',
        ): typeof resolved.first => {
          if (!probe.reading) {
            this.liveFields[tField] = initialFieldState();
            this.liveFields[hField] = initialFieldState();
            return probe;
          }
          const [t, h] = this.filterLive([
            [tField, probe.reading.temperature],
            [hField, probe.reading.humidity],
          ], now);
          return t !== null && h !== null
            ? { ...probe, reading: { ...probe.reading, temperature: t, humidity: h } }
            : { ...probe, reading: null, status: 'absent' as const };
        };
        const first = publish(resolved.first, 'probe1Temperature', 'probe1Humidity');
        const second = publish(resolved.second, 'probe2Temperature', 'probe2Humidity');
        const incomingAcceptedAt = second.reading
          ? Math.min(
            this.liveFields.probe2Temperature.acceptedAt ?? now,
            this.liveFields.probe2Humidity.acceptedAt ?? now)
          : undefined;
        this.data = {
          ...this.data, probesAt: now, updatedAt: now,
          ...(incomingAcceptedAt !== undefined ? { incomingAcceptedAt } : {}),
          probes: { first, second },
        };
      }
      this.emit();
    }
    const waiter = this.waiters.get(decoded.kind);
    if (waiter) {
      this.waiters.delete(decoded.kind);
      waiter(decoded);
    }
  };

  /**
   * Applique le filtre anti-saut à des champs d'une trame et met à jour
   * data.rejected (une entrée par champ actuellement écarté, effacée dès
   * que le champ accepte). Rend les valeurs à afficher, dans l'ordre.
   */
  private filterLive<const T extends readonly [LiveField, number][]>(
    fields: T, at: number,
  ): { [K in keyof T]: number | null } {
    const touched = new Set(fields.map(([field]) => field));
    const rejected: RejectedLiveValue[] = (this.data.rejected ?? [])
      .filter((r) => !touched.has(r.field));
    const values = fields.map(([field, raw]) => {
      const result = filterLiveField(field, this.liveFields[field], raw, at);
      this.liveFields[field] = result.state;
      if (result.rejected) rejected.push(result.rejected);
      return result.value;
    });
    this.data = { ...this.data, rejected };
    return values as { [K in keyof T]: number | null };
  }

  private onVisibilityChange = (): void => {
    const visible = this.visibility?.visibilityState
      ? this.visibility.visibilityState === 'visible'
      : this.visibility?.hidden !== true;
    if (!visible) {
      if (this.hiddenSince === null) this.hiddenSince = this.now();
      return;
    }
    const hiddenDuration = this.hiddenSince === null
      ? 0 : Math.max(0, this.now() - this.hiddenSince);
    this.hiddenSince = null;
    if (this.status !== 'connected' && this.status !== 'degraded') return;
    // Les timers sont bridés page masquée : suspendre l'échéance du
    // watchdog pendant cette durée, puis accorder le cycle de sonde
    // immédiat ci-dessous au lieu de déclarer la liaison morte d'emblée.
    if (hiddenDuration > 0 && this.lastValidFrameAt > 0) {
      this.lastValidFrameAt = Math.min(this.now(), this.lastValidFrameAt + hiddenDuration);
    }
    this.log('visibility', this.history.active
      ? 'page visible : transfert en cours, polling toujours suspendu'
      : 'page visible : polling immédiat (timers éventuellement bridés en arrière-plan)');
    void this.poll(this.generation);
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

  private startPolling(gen: number): Promise<void> {
    const tick = (): void => { void this.poll(gen); };
    const initial = this.poll(gen);
    this.initialPollPromise = initial;
    this.initialPollGeneration = gen;
    void initial.finally(() => {
      if (this.initialPollPromise === initial) {
        this.initialPollPromise = null;
        this.initialPollGeneration = null;
      }
    });
    this.pollTimer = setInterval(tick, this.timeouts.pollIntervalMs);
    return initial;
  }

  private async poll(gen: number): Promise<void> {
    if (this.polling || gen !== this.generation) return;
    if (this.status !== 'connected' && this.status !== 'degraded') return;
    // Polling suspendu pendant le transfert d'historique (mieux que VMI+,
    // dont le polling concurrent corrompt des trames dans la capture) :
    // pas d'écriture concurrente, pas de watchdog sur les données live.
    // Idem pendant le drainage du flood résiduel après une fin anticipée :
    // la VMI émet encore son tampon, elle ne répond pas au polling, et
    // le watchdog coupait la liaison alors qu'elle était vivante
    // (cas réel 14/12/2026). Les fragments résiduels repoussent le
    // watchdog via markValidFrame ; le polling reprend au silence.
    if (this.history.active) return;
    if (this.history.drainingResidual()) {
      if (this.statusDetail !== RESIDUAL_FLOOD_DETAIL) { this.statusDetail = RESIDUAL_FLOOD_DETAIL; this.emit(); }
      return;
    }
    if (this.statusDetail?.startsWith('Flood historique résiduel')
      && !this.history.residualFloodRecent()) {
      this.statusDetail = null;
      this.emit();
    }
    // Watchdog : des données sont attendues puisque le polling est actif.
    if (this.now() - this.lastValidFrameAt > this.timeouts.watchdogMs) {
      this.log('watchdog', `aucune trame valide depuis ${Math.round((this.now() - this.lastValidFrameAt) / 1000)} s : fermeture`);
      await this.disconnectInternal(gen, 'Aucune donnée reçue de la VMI (watchdog). Reconnexion manuelle requise.');
      return;
    }
    this.polling = true;
    let respondedAny = false;
    try {
      for (const { register, kind } of POLL_REGISTERS) {
        if (gen !== this.generation || !this.commandChar) break;
        const responded = await this.writeAndWait(register, 0, kind);
        if (responded) respondedAny = true;
        if (!responded) {
          this.log('poll', `pas de réponse ${kind} (registre ${register})`);
          // Isolation des flux : un registre muet (cas réel build 137 :
          // état sans réponse pendant le flood résiduel) ne doit pas
          // empêcher d'essayer salon et sondes, qui peuvent répondre.
        }
      }
      // État honnête si le plafond de sécurité a été atteint : connecté
      // ne veut pas dire mesures fraîches tant que le flood occupe la VMI.
      if (!respondedAny && this.history.residualFloodRecent()) {
        if (this.statusDetail !== RESIDUAL_FLOOD_DETAIL) { this.statusDetail = RESIDUAL_FLOOD_DETAIL; this.emit(); }
      } else if (respondedAny && this.statusDetail?.startsWith('Flood historique résiduel')) {
        this.statusDetail = null;
        this.emit();
      }
    } finally {
      this.polling = false;
    }
  }

  private async writeAndWait(register: number, value: number, kind: string): Promise<boolean> {
    try {
      return await this.commands.enqueue({
        label: `poll.${kind}`,
        priority: COMMAND_PRIORITY.poll,
        replaceKey: `poll.${kind}`,
        timeoutMs: this.timeouts.writeMs + this.timeouts.responseMs + 2_000,
        execute: () => this.writeAndWaitRaw(register, value, kind),
      });
    } catch {
      return false; // remplacé/annulé/timeout canal : traité comme sans réponse
    }
  }

  /**
   * Écriture GATT bornée pour l'appelant, mais pas libérée trop tôt :
   * un timeout local ne peut pas annuler la promesse sous-jacente, qui
   * peut encore aboutir. L'exécution reste donc tenue jusqu'à sa
   * terminaison réelle, afin que le canal sérialisé ne démarre pas la
   * commande suivante pendant que cette écriture est encore en vol.
   * Le timeout du canal rejette l'appelant pendant ce temps ; si
   * l'écriture ne se termine jamais, le canal reste occupé, comme le
   * contrat de CommandChannel le prévoit déjà.
   */
  private async writeGatt(char: BleCharacteristic, frame: Uint8Array<ArrayBuffer>): Promise<void> {
    const write = char.writeValueWithResponse?.bind(char)
      ?? char.writeValue?.bind(char)
      ?? char.writeValueWithoutResponse?.bind(char);
    if (!write) throw new Error('Caractéristique commande non inscriptible.');
    const writing = Promise.resolve(write(frame));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new StepTimeout('gatt.write', this.timeouts.writeMs));
      }, this.timeouts.writeMs);
    });
    try {
      await Promise.race([writing, timeout]);
    } catch (e) {
      if (timedOut) {
        this.log('gatt.write', `écriture toujours pendante après ${this.timeouts.writeMs} ms : `
          + 'canal tenu jusqu’à terminaison réelle');
        await writing.catch(() => { /* issue tardive journalisée par l’appelant */ });
      }
      throw e;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async writeAndWaitRaw(register: number, value: number, kind: string): Promise<boolean> {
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
      await this.writeGatt(char, frame);
    } catch (e) {
      if (waiterRef && this.waiters.get(kind) === waiterRef) this.waiters.delete(kind);
      this.log('gatt.write', `échec registre ${register} : ${errorMessage(e)}`, { errorName: errorName(e) });
      return false;
    }
    return response;
  }


  /** Écrit une trame via le canal sérialisé et attend la réponse, borné. */
  private async writeFrameAndWait(
    frame: Uint8Array<ArrayBuffer>, kind: string, ms: number,
    priority: number = COMMAND_PRIORITY.clock, label = `frame.${kind}`,
  ): Promise<VmiNotification | null> {
    try {
      return await this.commands.enqueue({
        label,
        priority,
        timeoutMs: this.timeouts.writeMs + ms + 2_000,
        execute: () => this.writeFrameAndWaitRaw(frame, kind, ms),
      });
    } catch {
      return null; // annulé/timeout canal : traité comme sans réponse
    }
  }

  private async writeFrameAndWaitRaw(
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
      await this.writeGatt(char, frame);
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
   * Téléchargement de l'historique : voir HistoryTransfer.
   * `full` = « Tout retélécharger », aucun arrêt anticipé.
   */
  async downloadHistory(full = false): Promise<void> {
    // Même garde pour un clic manuel très précoce : ne jamais laisser
    // le transfert suspendre le tout premier polling de la session.
    // L'attente est bornée par les timeouts de réponse du polling.
    if (this.initialPollPromise && this.initialPollGeneration === this.generation) {
      this.log('history', 'démarrage différé jusqu’à la fin du premier polling');
      await this.initialPollPromise;
    }
    return this.history.download({ full });
  }

  /** Efface l'historique BLE local (confirmation côté UI) ; false si échec signalé. */
  async clearHistory(): Promise<boolean> { return this.history.clear(); }

  /** Restaure des lignes d'historique depuis une sauvegarde. */
  async restoreHistoryLines(
    lines: (string | { line: string; partial: boolean; abandoned?: boolean })[], header: string | null,
  ): Promise<HistoryRestoreResult> {
    return this.history.restoreLines(lines, header);
  }

  async mergeRestoredClockJournal(
    entries: Parameters<HistoryTransfer['mergeRestoredClockJournal']>[0],
  ): Promise<boolean> {
    return this.history.mergeRestoredClockJournal(entries);
  }

  /** Annulation manuelle : la VMI peut continuer d'émettre, on ignore. */
  cancelHistory(): void { this.history.cancel(); }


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
    this.history.finishIfActive('déconnexion');
    // Les demandes en attente ne doivent pas s'exécuter sur la connexion suivante.
    this.commands.cancelWaiting();
    // Déconnexion (ou échec de connexion) sans transfert : libérer aussi.
    this.wakeLock.release();
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.waiters.clear();
    this.detachCharacteristicListeners();
    this.commandChar = null;
    this.telemetryChar = null;
    this.connectedAt = null;
    this.initialPollPromise = null;
    this.initialPollGeneration = null;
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
