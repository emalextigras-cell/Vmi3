import {
  CHAR_COMMAND, CHAR_TELEMETRY, POLL_REGISTERS, SERVICE_COMMAND, SERVICE_TELEMETRY,
  commandFrame, decodeNotification, type VmiNotification,
} from '../protocol/vmi';
import type {
  BleCharacteristic, BleDevice, BleValueEvent, BluetoothLike, DiagnosticEntry,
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
 * - notifications télémétrie ET commande optionnelles : un blocage passe en
 *   mode dégradé explicite au lieu de tuer la session ;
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
      deviceName: this.device?.name ?? null,
      degradedReasons: [...this.degradedReasons],
      lastError: this.lastError,
      data: { ...this.data },
      diagnostic: [...this.diagnostic],
      connectedAt: this.connectedAt,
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

  /** Connexion manuelle. Ne jamais appeler automatiquement. */
  async connect(): Promise<void> {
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
      this.setStatus('selecting');
      const device = await this.step('requestDevice', 120_000, () =>
        this.bluetooth!.requestDevice({ acceptAllDevices: true, optionalServices: [SERVICE_COMMAND, SERVICE_TELEMETRY] }));
      if (gen !== this.generation) return;
      this.device = device;
      device.addEventListener('gattserverdisconnected', this.onGattDisconnected);
      if (!device.gatt) throw new Error('Appareil sans serveur GATT.');

      this.setStatus('connecting');
      const server = await this.step('gatt.connect', this.timeouts.gattConnectMs, () => device.gatt!.connect());
      if (gen !== this.generation) return;

      this.setStatus('discovering');
      const commandService = await this.step('service.command', this.timeouts.discoveryMs,
        () => server.getPrimaryService(SERVICE_COMMAND));
      this.commandChar = await this.step('characteristic.command', this.timeouts.discoveryMs,
        () => commandService.getCharacteristic(CHAR_COMMAND));
      const telemetryService = await this.step('service.telemetry', this.timeouts.discoveryMs,
        () => server.getPrimaryService(SERVICE_TELEMETRY));
      this.telemetryChar = await this.step('characteristic.telemetry', this.timeouts.discoveryMs,
        () => telemetryService.getCharacteristic(CHAR_TELEMETRY));
      if (gen !== this.generation) return;

      this.commandChar.addEventListener('characteristicvaluechanged', this.onNotification);
      this.telemetryChar.addEventListener('characteristicvaluechanged', this.onNotification);

      this.setStatus('enabling-notifications');
      // Télémétrie d’abord (comme Vmi2) mais OPTIONNELLE : c’est l’étape qui
      // bloquait 28 s sur le terrain. Un échec dégrade, ne tue pas la session.
      await this.enableNotifications(this.telemetryChar, 'notifications.telemetry',
        this.timeouts.telemetryNotificationsMs,
        'Notifications télémétrie indisponibles : données via polling commande uniquement.');
      await this.enableNotifications(this.commandChar, 'notifications.command',
        this.timeouts.commandNotificationsMs,
        'Notifications commande indisponibles : réponses possiblement absentes.');
      if (gen !== this.generation) return;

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

  private async enableNotifications(
    char: BleCharacteristic, stepName: string, ms: number, degradedReason: string,
  ): Promise<void> {
    const started = this.now();
    this.log(stepName, `début (notify=${String(char.properties?.notify === true)})`);
    try {
      await withTimeout(char.startNotifications(), ms, stepName);
      this.log(stepName, 'ok', { durationMs: this.now() - started });
    } catch (e) {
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
    const device = this.device;
    let confirmed = !device?.gatt?.connected;
    if (device?.gatt?.connected) {
      const started = this.now();
      confirmed = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => { this.disconnectWaiter = null; resolve(!device.gatt?.connected); },
          this.timeouts.disconnectMs);
        this.disconnectWaiter = () => { clearTimeout(timer); resolve(true); };
        try { device.gatt?.disconnect(); } catch { /* confirmation par état */ }
        if (!device.gatt?.connected) { clearTimeout(timer); this.disconnectWaiter = null; resolve(true); }
      });
      this.log('disconnect', confirmed ? 'confirmée' : 'NON confirmée', { durationMs: this.now() - started });
    }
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
      this.device?.removeEventListener('gattserverdisconnected', this.onGattDisconnected);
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
