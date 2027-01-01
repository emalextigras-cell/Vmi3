import { describe, expect, it } from 'vitest';
import { VmiBleSession } from './session';
import type { BleCharacteristic, BleDevice, BleValueEvent, BluetoothLike, LockManagerLike } from './types';
import type { VisibilityLike, WakeLockLike, WakeLockSentinelLike } from './wake-lock';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeChar implements BleCharacteristic {
  uuid: string | undefined;
  properties = { notify: true, indicate: false, read: true, write: true, writeWithoutResponse: false };
  readCalls = 0;
  listeners = new Set<(e: BleValueEvent) => void>();
  writes: Uint8Array[] = [];
  startCalls = 0;
  stopCalls = 0;
  notificationsEnabled = false;
  constructor(private opts: {
    hangNotifications?: boolean; hangTimes?: number; rejectNotifications?: boolean;
    onWrite?: (f: Uint8Array) => void; label?: string; order?: string[];
    writeDelayMs?: number | ((f: Uint8Array) => number) | undefined;
    uuid?: string; indicateOnly?: boolean; emitOnStart?: boolean;
    stopHang?: boolean | undefined; stopReject?: boolean | undefined; hangFromCall?: number | undefined;
  } = {}) {
    this.uuid = opts.uuid;
    if (opts.indicateOnly) this.properties = { ...this.properties, notify: false, indicate: true };
  }
  async readValue(): Promise<DataView> { this.readCalls++; return new DataView(new ArrayBuffer(1)); }
  async startNotifications(): Promise<BleCharacteristic> {
    this.startCalls++;
    this.opts.order?.push(this.opts.label ?? '?');
    if (this.opts.emitOnStart) this.emit(new Uint8Array([0xde, 0xad]));
    if (this.opts.rejectNotifications) throw new Error('notifications refusées');
    if (this.opts.hangNotifications || this.startCalls <= (this.opts.hangTimes ?? 0)
      || (this.opts.hangFromCall !== undefined && this.startCalls >= this.opts.hangFromCall)) {
      return new Promise(() => { /* pendante comme sur le terrain */ });
    }
    this.notificationsEnabled = true;
    return this;
  }
  async stopNotifications(): Promise<BleCharacteristic> {
    this.stopCalls++;
    if (this.opts.stopReject) throw new Error('stop refusé');
    if (this.opts.stopHang) return new Promise<BleCharacteristic>(() => { /* pendante */ });
    this.notificationsEnabled = false;
    return this;
  }
  async writeValueWithResponse(value: BufferSource): Promise<void> {
    const frame = new Uint8Array(value as ArrayBuffer);
    this.writes.push(frame);
    this.opts.onWrite?.(frame);
    const delay = typeof this.opts.writeDelayMs === 'function'
      ? this.opts.writeDelayMs(frame) : this.opts.writeDelayMs ?? 0;
    if (delay > 0) await sleep(delay);
  }
  addEventListener(_t: 'characteristicvaluechanged', l: (e: BleValueEvent) => void): void { this.listeners.add(l); }
  removeEventListener(_t: 'characteristicvaluechanged', l: (e: BleValueEvent) => void): void { this.listeners.delete(l); }
  emit(bytes: Uint8Array): void {
    const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (const l of this.listeners) l({ target: Object.assign(this, { value }) });
  }
}

function stateFrame(): Uint8Array {
  const payload = new Array<number>(55).fill(0);
  payload[17] = 100; payload[28] = 1; payload[29] = 2; payload[43] = 2;
  const frameLength = payload.length + 6;
  const bytes = new Uint8Array(frameLength);
  bytes[0] = 0xa5; bytes[1] = 0xb6; bytes[2] = 0x01; bytes[4] = frameLength - 6;
  bytes.set(payload, 5);
  let checksum = 0;
  for (let i = 2; i < frameLength - 2; i++) checksum ^= bytes[i] ?? 0;
  bytes[frameLength - 1] = checksum;
  return bytes;
}

function notificationFrame(type: number, payload: number[]): Uint8Array {
  const frameLength = payload.length + 6;
  const bytes = new Uint8Array(Math.max(frameLength, 6));
  bytes[0] = 0xa5; bytes[1] = 0xb6; bytes[2] = type; bytes[4] = frameLength - 6;
  bytes.set(payload, 5);
  let checksum = 0;
  for (let i = 2; i < frameLength - 2; i++) checksum ^= bytes[i] ?? 0;
  bytes[frameLength - 1] = checksum;
  return bytes;
}

function historyFrame(sequence: number, chunkIndex: number, text: string): Uint8Array {
  const bytes = new Uint8Array(116);
  bytes.set([0xa5, 0xb6, 0x30, 0x06, 0x6e], 0);
  bytes[9] = sequence & 0xff; bytes[10] = sequence >> 8;
  bytes[11] = 5; bytes[12] = chunkIndex;
  for (let i = 0; i < text.length && 14 + i < 99; i++) bytes[14 + i] = text.charCodeAt(i) & 0xff;
  let checksum = 0;
  for (let i = 2; i < 114; i++) checksum ^= bytes[i] ?? 0;
  bytes[115] = checksum;
  return bytes;
}

class FakeVisibility implements VisibilityLike {
  visibilityState = 'visible';
  hidden = false;
  private listeners = new Set<() => void>();
  addEventListener(_t: 'visibilitychange', l: () => void): void { this.listeners.add(l); }
  removeEventListener(_t: 'visibilitychange', l: () => void): void { this.listeners.delete(l); }
  set(state: 'visible' | 'hidden'): void {
    this.visibilityState = state;
    this.hidden = state === 'hidden';
    for (const l of this.listeners) l();
  }
}

interface ExtraSpec {
  service: 'command' | 'telemetry'; uuid: string; label: string;
  hang?: boolean; reject?: boolean; indicateOnly?: boolean; emitOnStart?: boolean;
}

function makeWorld(opts: {
  telemetryHangs?: boolean; telemetryHangTimes?: number; telemetryRejects?: boolean;
  lockAvailable?: boolean; withLocks?: boolean; serviceNotFoundTimes?: number;
  extras?: ExtraSpec[];
  stopHang?: boolean; telemetryHangFromCall?: number; gattHangTimes?: number;
  clockAck?: boolean; historyInactivityMs?: number; historyNoLineMs?: number; historyMaxMs?: number; historyResponder?: (frame: Uint8Array, emit: (b: Uint8Array) => void) => void;
  pollIntervalMs?: number; watchdogMs?: number; silentState?: boolean; historyDrainSilenceMs?: number; historyDrainSafetyMs?: number; silentPoll?: boolean;
  wakeLock?: WakeLockLike | null; visibility?: VisibilityLike | null; now?: () => number;
  writeMs?: number; commandWriteDelayMs?: number | ((f: Uint8Array) => number);
} = {}) {
  const order: string[] = [];
  const telemetry = new FakeChar({
    uuid: '0003caa2-0000-1000-8000-00805f9b0131',
    hangNotifications: opts.telemetryHangs ?? false,
    hangTimes: opts.telemetryHangTimes ?? 0,
    rejectNotifications: opts.telemetryRejects ?? false,
    label: 'telemetry', order,
    stopHang: opts.stopHang,
    hangFromCall: opts.telemetryHangFromCall,
  });
  const command = new FakeChar({
    uuid: '0003cbb1-0000-1000-8000-00805f9b0131',
    label: 'command', order, stopHang: opts.stopHang,
    writeDelayMs: opts.commandWriteDelayMs,
    onWrite: (frame) => {
      if (frame[2] === 0x1a && opts.clockAck !== false) {
        if (telemetry.notificationsEnabled) queueMicrotask(() => telemetry.emit(notificationFrame(0x23, [0])));
      } else if (frame[5] === 3 && !opts.silentState && !opts.silentPoll && command.notificationsEnabled) queueMicrotask(() => command.emit(stateFrame()));
      else if (frame[5] === 6 && opts.silentState && !opts.silentPoll && telemetry.notificationsEnabled) queueMicrotask(() => telemetry.emit(notificationFrame(0x02, [0,0,0,0,0,3,20,0,50])));
      else if (frame[5] === 7 && opts.silentState && !opts.silentPoll && telemetry.notificationsEnabled) queueMicrotask(() => telemetry.emit(notificationFrame(0x03, [0,10,0,40,0,1,12,0,45])));
      opts.historyResponder?.(frame, (b) => telemetry.emit(b));
    },
  });
  const extras = (opts.extras ?? []).map((spec) => ({
    spec,
    char: new FakeChar({
      uuid: spec.uuid, label: spec.label, order,
      hangNotifications: spec.hang ?? false,
      rejectNotifications: spec.reject ?? false,
      indicateOnly: spec.indicateOnly ?? false,
      emitOnStart: spec.emitOnStart ?? false,
    }),
  }));
  const serviceFor = (uuid: string) => {
    const isCommand = uuid.includes('cbbb');
    const main = isCommand ? command : telemetry;
    const mine = extras.filter((x) => (x.spec.service === 'command') === isCommand).map((x) => x.char);
    return {
      uuid,
      async getCharacteristic(u: string) {
        return [main, ...mine].find((c) => c.uuid === u) ?? main;
      },
      async getCharacteristics() { return [main, ...mine]; },
    };
  };
  let serviceCalls = 0; let fullDiscoveryCalls = 0; let gattConnectCalls = 0;
  const disconnectListeners = new Set<() => void>();
  const device: BleDevice = {
    id: 'vmi-1', name: 'VMI Purevent',
    gatt: {
      connected: false,
      async connect() {
        gattConnectCalls++;
        if (gattConnectCalls <= (opts.gattHangTimes ?? 0)) return new Promise(() => { /* pendante */ });
        this.connected = true; return this;
      },
      disconnect() {
        this.connected = false;
        queueMicrotask(() => disconnectListeners.forEach((l) => { l(); }));
      },
      async getPrimaryService(uuid: string) {
        serviceCalls++;
        if (serviceCalls <= (opts.serviceNotFoundTimes ?? 0)) {
          throw Object.assign(new Error(`No Services matching UUID ${uuid} found in Device.`), { name: 'NotFoundError' });
        }
        return serviceFor(uuid);
      },
      async getPrimaryServices() {
        fullDiscoveryCalls++;
        return [
          serviceFor('0003cbbb-0000-1000-8000-00805f9b0131'),
          serviceFor('0003cab5-0000-1000-8000-00805f9b0131'),
        ];
      },
    },
    addEventListener(_t, l) { disconnectListeners.add(l); },
    removeEventListener(_t, l) { disconnectListeners.delete(l); },
  };
  let requestDeviceCalls = 0;
  const bluetooth: BluetoothLike = { async requestDevice() { requestDeviceCalls++; return device; } };
  let lockHeld = false;
  const locks: LockManagerLike = {
    async request(_name, _options, callback) {
      if (opts.lockAvailable === false || lockHeld) return callback(null);
      lockHeld = true;
      try { return await callback({}); } finally { lockHeld = false; }
    },
  };
  const memory = new Map<string, string>();
  const memoryStorage = {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => { memory.set(k, v); },
    removeItem: (k: string) => { memory.delete(k); },
  };
  const session = new VmiBleSession({
    bluetooth,
    ...(opts.now ? { now: opts.now } : {}),
    locks: opts.withLocks === false ? null : locks,
    timeouts: {
      telemetryNotificationsMs: 30, commandNotificationsMs: 30, responseMs: 50,
      ...(opts.writeMs !== undefined ? { writeMs: opts.writeMs } : {}),
      pollIntervalMs: opts.pollIntervalMs ?? 10_000,
      watchdogMs: opts.watchdogMs ?? 60_000, disconnectMs: 200,
      retryDelayMs: 10, retryLongDelayMs: 10, preNotificationDelayMs: 1, settleAfterConnectMs: 1,
      extraNotificationsMs: 30,
      postDisconnectCooldownMs: 20, stopNotificationsMs: 20, gattConnectMs: 30,
      clockAckMs: 30, historyInactivityMs: opts.historyInactivityMs ?? 60, historyResponseMs: 50,
      historyNoLineMs: opts.historyNoLineMs ?? 60_000, historyMaxMs: opts.historyMaxMs ?? 60_000,
      historyDrainSilenceMs: opts.historyDrainSilenceMs ?? 30,
      historyDrainSafetyMs: opts.historyDrainSafetyMs ?? 500, historyFirstLineMs: 60_000,
    },
    storage: memoryStorage,
    wakeLock: opts.wakeLock ?? null,
    visibility: opts.visibility ?? null,
  });
  return { session, command, telemetry, extras, device, order, memory, fullDiscoveryCalls: () => fullDiscoveryCalls, gattConnectCalls: () => gattConnectCalls, isLockHeld: () => lockHeld, requestDeviceCalls: () => requestDeviceCalls };
}

describe('VmiBleSession', () => {
  it('connecte, reçoit les données du polling, déconnecte et libère le verrou', async () => {
    const { session, isLockHeld } = makeWorld();
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('connected');
    expect(snap.data.state?.volume).toBe(100);
    expect(isLockHeld()).toBe(true);
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
    await sleep(0);
    expect(isLockHeld()).toBe(false);
  });

  it('timeout d’écriture GATT : canal tenu jusqu’à terminaison réelle, pas d’écriture concurrente', async () => {
    // Écriture état pendante 90 ms, timeout local 20 ms : avant le
    // correctif, l'exécution retournait au timeout et le registre
    // suivant partait pendant que l'écriture était encore en vol.
    const { session, command } = makeWorld({
      silentPoll: true, writeMs: 20,
      commandWriteDelayMs: (f) => (f[5] === 3 ? 90 : 0),
    });
    const connecting = session.connect();
    await sleep(60);
    expect(command.writes.map((f) => f[5])).toEqual([3]);
    await connecting;
    // Après terminaison réelle, le polling a repris son cours.
    expect(command.writes.map((f) => f[5])).toContain(6);
    expect(session.snapshot().diagnostic.some((d) => d.step === 'gatt.write'
      && d.message.includes('canal tenu'))).toBe(true);
    await session.disconnect();
  });

  it('caractérisation : waiter par genre, une trame spontanée du même genre confirme le polling', async () => {
    // Aucun identifiant de corrélation dans le protocole : une trame
    // état arrivée pendant l'écriture, sans réponse au registre lu,
    // résout l'attente. Indéterminé firmware, caractérisé tel quel.
    const { session, command } = makeWorld({
      silentPoll: true, writeMs: 200,
      commandWriteDelayMs: (f) => (f[5] === 3 ? 60 : 0),
    });
    const connecting = session.connect();
    // Première écriture registre 3 = sonde de connexion ; la deuxième
    // est le polling initial dont on caractérise le waiter.
    while (command.writes.filter((f) => f[5] === 3).length < 2) await sleep(5);
    command.emit(stateFrame());
    await connecting;
    expect(session.snapshot().data.state?.volume).toBe(100);
    expect(session.snapshot().diagnostic.some((d) => d.step === 'poll'
      && d.message.includes('pas de réponse state'))).toBe(false);
    await session.disconnect();
  });

  it('télémétrie rejetée franchement -> mode dégradé viable, polling OK', async () => {
    const { session } = makeWorld({ telemetryRejects: true });
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('degraded');
    expect(snap.degradedReasons.join(' ')).toContain('télémétrie');
    expect(snap.data.state?.volume).toBe(100); // file GATT libre, polling fonctionne
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
  });

  it('notifications pendantes à la 1re tentative puis OK à la 2e -> connecté (cas réel 2026-12-12)', async () => {
    const { session, telemetry, isLockHeld } = makeWorld({ telemetryHangTimes: 1 });
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('connected');
    expect(snap.degradedReasons).toEqual([]);
    expect(telemetry.startCalls).toBe(2);
    expect(snap.data.state?.volume).toBe(100);
    expect(isLockHeld()).toBe(true);
    expect(snap.diagnostic.some((d) => d.step === 'connect.attempt' && d.message.includes('tentative 2/3'))).toBe(true);
    expect(snap.diagnostic.some((d) => d.step === 'notifications.telemetry' && d.errorName === 'TimeoutError')).toBe(true);
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
  });

  it('notifications toujours pendantes -> erreur bornée, verrou libéré, pas de dégradé fantôme', async () => {
    const { session, telemetry, device, isLockHeld } = makeWorld({ telemetryHangs: true });
    await session.connect();
    const snap = session.snapshot();
    expect(snap.status).toBe('error');
    expect(snap.lastError).toContain('3 tentatives');
    expect(snap.lastError).toContain('Attends une minute');
    expect(snap.degradedReasons).toEqual([]);
    expect(telemetry.startCalls).toBe(2); // tentative 2 : sans activation
    expect(device.gatt?.connected).toBe(false);
    await sleep(0);
    expect(isLockHeld()).toBe(false);
  });

  it('stopNotifications plafonné à la déconnexion volontaire, reconnexion sur appareil réutilisé', async () => {
    const { session, telemetry, command, isLockHeld, requestDeviceCalls } = makeWorld();
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    expect(requestDeviceCalls()).toBe(1);
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
    expect(telemetry.stopCalls).toBe(1); // désabonnement CCCD (itération 6)
    expect(command.stopCalls).toBe(1);
    expect(session.snapshot().hasKnownDevice).toBe(true);
    await sleep(0);
    expect(isLockHeld()).toBe(false);
    const started = Date.now();
    await session.connect();
    expect(Date.now() - started).toBeGreaterThanOrEqual(15); // délai de stabilisation respecté
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    expect(session.snapshot().data.state?.volume).toBe(100);
    expect(requestDeviceCalls()).toBe(1); // sélecteur non rouvert
    expect(session.snapshot().diagnostic.some((d) => d.message.includes('appareil réutilisé'))).toBe(true);
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
  });

  it('après échec complet, la prochaine connexion repasse par le sélecteur', async () => {
    const { session, requestDeviceCalls } = makeWorld({ telemetryHangs: true });
    await session.connect();
    expect(session.snapshot().status).toBe('error');
    expect(requestDeviceCalls()).toBe(1);
    expect(session.snapshot().hasKnownDevice).toBe(false);
    await session.connect();
    expect(requestDeviceCalls()).toBe(2);
  });

  it('échec télémétrie puis succès commande d’abord à la tentative 2', async () => {
    const { session, order, command } = makeWorld({ telemetryHangTimes: 1 });
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    // Tentative 1 : telemetry (pendante). Tentative 2 : command puis telemetry.
    expect(order).toEqual(['telemetry', 'command', 'telemetry']);
    expect(command.readCalls).toBe(0); // plus de readValue préalable (il pend aussi)
    expect(session.snapshot().diagnostic.some((d) => d.message.includes('commande d’abord'))).toBe(true);
    await session.disconnect();
  });

  it('NotFoundError de service réessayable puis succès', async () => {
    const { session } = makeWorld({ serviceNotFoundTimes: 1 });
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    expect(session.snapshot().diagnostic.some((d) => d.message.includes('cache GATT incohérent'))).toBe(true);
    await session.disconnect();
  });

  it('deux échecs puis découverte complète à la tentative 3', async () => {
    const { session, fullDiscoveryCalls } = makeWorld({ telemetryHangTimes: 1 });
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    expect(fullDiscoveryCalls()).toBe(1);
    expect(session.snapshot().diagnostic.some((d) => d.step === 'discovery.full')).toBe(true);
    await session.disconnect();
  });

  it('verrou refusé (autre onglet) -> fail-closed, pas de sélection', async () => {
    const { session, device } = makeWorld({ lockAvailable: false });
    await session.connect();
    expect(session.snapshot().status).toBe('error');
    expect(session.snapshot().lastError).toContain('autre page');
    expect(device.gatt?.connected).toBe(false);
  });

  it('sans Web Locks -> connexion refusée', async () => {
    const { session } = makeWorld({ withLocks: false });
    await session.connect();
    expect(session.snapshot().status).toBe('error');
    expect(session.snapshot().lastError).toContain('Web Locks');
  });

  it('pas de reconnexion automatique après perte de liaison', async () => {
    const { session, device } = makeWorld();
    await session.connect();
    device.gatt?.disconnect();
    await sleep(20);
    expect(session.snapshot().status).toBe('error');
    expect(session.snapshot().lastError).toContain('manuelle');
    await sleep(30);
    expect(session.snapshot().status).toBe('error'); // toujours pas reconnecté
  });

  it('énumère et s’abonne à toutes les caractéristiques notify/indicate, inventaire journalisé', async () => {
    const { session, extras, order } = makeWorld({
      extras: [
        { service: 'command', uuid: '0003cbb2-0000-1000-8000-00805f9b0131', label: 'extra-cmd' },
        { service: 'telemetry', uuid: '0003caa3-0000-1000-8000-00805f9b0131', label: 'extra-tel', indicateOnly: true },
      ],
    });
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('connected');
    expect(snap.data.state?.volume).toBe(100);
    // Annexes abonnées avant les canaux données, ordre journalisé.
    expect(order).toEqual(['extra-cmd', 'extra-tel', 'telemetry', 'command']);
    for (const x of extras) expect(x.char.startCalls).toBe(1);
    const inventory = snap.diagnostic.filter((d) => d.step === 'characteristics.inventory');
    expect(inventory).toHaveLength(8); // 2 tentatives : sonde sans activation, puis standard
    expect(inventory.some((d) => d.message.includes('0003cbb1-0000-1000-8000-00805f9b0131')
      && d.message.includes('notify') && d.message.includes('canal données'))).toBe(true);
    expect(inventory.some((d) => d.message.includes('0003caa3-0000-1000-8000-00805f9b0131')
      && d.message.includes('indicate'))).toBe(true);
    expect(snap.diagnostic.some((d) => d.step === 'notifications.order')).toBe(true);
    expect(snap.diagnostic.some((d) => d.step === 'characteristics.listeners')).toBe(true);
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
  });

  it('notification spontanée sur caractéristique annexe : comptée, ignorée, session intacte', async () => {
    const { session, extras } = makeWorld({
      extras: [{ service: 'telemetry', uuid: '0003caa3-0000-1000-8000-00805f9b0131', label: 'extra-tel', emitOnStart: true }],
    });
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    extras[0]!.char.emit(new Uint8Array([1, 2, 3]));
    const snap = session.snapshot();
    expect(snap.status).toBe('connected');
    expect(snap.data.state?.volume).toBe(100);
    const notes = snap.diagnostic.filter((d) => d.step === 'notifications.extra');
    expect(notes.some((d) => d.message.includes('n°1'))).toBe(true);
    expect(notes.some((d) => d.message.includes('n°2'))).toBe(true);
    await session.disconnect();
  });

  it('abonnement annexe pendant -> abandon borné, erreur propre, verrou libéré', async () => {
    const { session, extras, device, isLockHeld } = makeWorld({
      extras: [{ service: 'command', uuid: '0003cbb2-0000-1000-8000-00805f9b0131', label: 'extra-cmd', hang: true }],
    });
    await session.connect();
    const snap = session.snapshot();
    expect(snap.status).toBe('error');
    expect(snap.lastError).toContain('3 tentatives');
    expect(extras[0]!.char.startCalls).toBe(2); // tentative 2 : sans activation
    expect(device.gatt?.connected).toBe(false);
    await sleep(0);
    expect(isLockHeld()).toBe(false);
  });

  it('abonnement annexe rejeté franchement -> ignoré, pas de mode dégradé', async () => {
    const { session } = makeWorld({
      extras: [{ service: 'command', uuid: '0003cbb2-0000-1000-8000-00805f9b0131', label: 'extra-cmd', reject: true }],
    });
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('connected');
    expect(snap.degradedReasons).toEqual([]);
    expect(snap.diagnostic.some((d) => d.message.includes('rejetée, ignorée'))).toBe(true);
    await session.disconnect();
  });




  it('stopNotifications pendant -> plafonné, déconnexion quand même confirmée', async () => {
    const { session, telemetry, command, isLockHeld } = makeWorld({ stopHang: true });
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    const started = Date.now();
    await session.disconnect();
    expect(Date.now() - started).toBeLessThan(500);
    expect(telemetry.stopCalls).toBe(1);
    expect(command.stopCalls).toBe(1);
    expect(session.snapshot().status).toBe('idle');
    expect(session.snapshot().diagnostic.some((d) => d.step === 'notifications.stop.telemetry'
      && d.message.includes('ignoré'))).toBe(true);
    await sleep(0);
    expect(isLockHeld()).toBe(false);
  });

  it('aucune lecture CCCD avant abonnement (retirée : elle pendait dans l’état bloqué)', async () => {
    const { session } = makeWorld();
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    expect(session.snapshot().diagnostic.some((d) => d.step.startsWith('cccd.'))).toBe(false);
    expect(session.snapshot().diagnostic.some((d) => d.message.includes('session réussie n°1'))).toBe(true);
    await session.disconnect();
  });

  it('gatt.connect pendante à la 1re tentative puis OK à la 2e -> connecté (cas réel 20:38)', async () => {
    const { session, gattConnectCalls, isLockHeld } = makeWorld({ gattHangTimes: 1 });
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('connected');
    expect(gattConnectCalls()).toBe(2);
    expect(snap.data.state?.volume).toBe(100);
    expect(isLockHeld()).toBe(true);
    expect(snap.diagnostic.some((d) => d.step === 'connect.attempt'
      && d.message.includes('gatt.connect pendante'))).toBe(true);
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
  });

  it('gatt.connect toujours pendante -> erreur bornée après 3 tentatives, verrou libéré', async () => {
    const { session, gattConnectCalls, device, isLockHeld } = makeWorld({ gattHangTimes: 99 });
    await session.connect();
    const snap = session.snapshot();
    expect(snap.status).toBe('error');
    expect(snap.lastError).toContain('3 tentatives');
    expect(snap.lastError).toContain('gatt.connect pendante');
    expect(gattConnectCalls()).toBe(3);
    expect(device.gatt?.connected).toBe(false);
    await sleep(0);
    expect(isLockHeld()).toBe(false);
  });

  it('blocage après une session réussie -> compteur journalisé, message « quelques minutes »', async () => {
    const { session } = makeWorld({ telemetryHangFromCall: 2 });
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    await session.disconnect();
    await sleep(30); // stabilisation
    await session.connect();
    const snap = session.snapshot();
    expect(snap.status).toBe('error');
    expect(snap.lastError).toContain('1 session(s) réussie(s)');
    expect(snap.lastError).toContain('quelques minutes');
    expect(snap.diagnostic.some((d) => d.message.includes('session réussie n°1'))).toBe(true);
  });
});

describe('mise à l’heure et historique', () => {
  it('envoie la trame 0x1A à la connexion et journalise l’ack 0x23', async () => {
    const { session, command } = makeWorld();
    await session.connect();
    await sleep(20);
    expect(command.writes.some((f) => f[2] === 0x1a)).toBe(true);
    expect(session.snapshot().clockSynced).toBe(true);
    expect(session.snapshot().diagnostic.some((d) => d.step === 'clock.sync'
      && d.message.includes('ack 0x23'))).toBe(true);
    await session.disconnect();
  });

  it('ack horloge absent : session poursuivie, polling actif', async () => {
    const { session } = makeWorld({ clockAck: false });
    await session.connect();
    await sleep(60);
    expect(session.snapshot().status).toBe('connected');
    expect(session.snapshot().clockSynced).toBe(false);
    expect(session.snapshot().data.state?.volume).toBe(100);
    await session.disconnect();
  });

  it('connexion seule : mesures et horloge, aucune trame historique', async () => {
    const { session, command } = makeWorld();
    await session.connect();
    await sleep(60);
    const registers = command.writes.map((f) => f[5]);
    expect(registers).toEqual(expect.arrayContaining([3, 6, 7]));
    expect(registers).not.toContain(0x2c);
    expect(registers).not.toContain(0x20);
    expect(registers).not.toContain(0x22);
    expect(session.snapshot().history.status).toBe('idle');
    expect(session.snapshot().diagnostic.some((d) => d.step === 'history.auto')).toBe(false);
    await session.disconnect();
  });

  it('historique manuel demandé dès « connecté » attend le premier polling', async () => {
    // Diagnostic exact : connecté 13:30:54, historique démarré à
    // +3,7 s avant tout polling, terminé à +9,3 s, puis flood
    // résiduel ; à +60 s aucun flux reçu, tous « figés ».
    const { session, command } = makeWorld({
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 0, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => emit(historyFrame(0, 0, 'Date;Event;Vol\r')));
      },
    });
    let downloading: Promise<void> | null = null;
    const unsubscribe = session.subscribe((snap) => {
      if (snap.status === 'connected' && downloading === null) {
        // Clic manuel immédiat, avant la fin du premier polling.
        downloading = session.downloadHistory();
      }
    });
    await session.connect();
    await downloading;
    unsubscribe();
    const snap = session.snapshot();
    const registers = command.writes.map((f) => f[5]);
    expect(snap.data.state?.volume).toBe(100);
    expect(snap.data.stateAt).toBeGreaterThanOrEqual(snap.connectedAt!);
    // Mesures (registre 3) et horloge (0x1A, frame[2]) avant historique.
    expect(registers.indexOf(3)).toBeGreaterThanOrEqual(0);
    expect(registers.indexOf(3)).toBeLessThan(registers.indexOf(0x2c));
    expect(command.writes.findIndex((f) => f[2] === 0x1a))
      .toBeLessThan(registers.indexOf(0x2c));
    expect(snap.diagnostic.some((d) => d.step === 'poll.initial')).toBe(true);
    expect(snap.diagnostic.some((d) => d.step === 'history.auto')).toBe(false);
    await session.disconnect();
  });

  it('isolation polling : état muet n’empêche pas salon et sondes', async () => {
    const { session, command } = makeWorld({ silentState: true });
    await session.connect();
    await sleep(30);
    const snap = session.snapshot();
    expect(command.writes.map((f) => f[5])).toEqual(expect.arrayContaining([3, 6, 7]));
    expect(snap.data.state).toBeUndefined();
    expect(snap.data.room).not.toBeNull();
    expect(snap.data.probes).not.toBeNull();
    expect(snap.diagnostic.some((d) => d.message.includes('pas de réponse state'))).toBe(true);
    await session.disconnect();
  });

  it('retour page visible : polling immédiat sans attendre le tick bridé', async () => {
    const visibility = new FakeVisibility();
    const { session, command } = makeWorld({ visibility, pollIntervalMs: 10_000 });
    await session.connect();
    const before = command.writes.filter((f) => f[5] === 3).length;
    visibility.set('hidden');
    await sleep(20);
    expect(command.writes.filter((f) => f[5] === 3).length).toBe(before);
    visibility.set('visible');
    await sleep(20);
    expect(command.writes.filter((f) => f[5] === 3).length).toBeGreaterThan(before);
    expect(session.snapshot().diagnostic.some((d) => d.step === 'visibility')).toBe(true);
    await session.disconnect();
  });

  it('retour visible après arrière-plan prolongé : watchdog suspendu, sonde accordée', async () => {
    const visibility = new FakeVisibility();
    let now = Date.now();
    const { session, command } = makeWorld({
      visibility, pollIntervalMs: 10_000, watchdogMs: 35_000, now: () => now,
    });
    await session.connect();
    const before = command.writes.filter((f) => f[5] === 3).length;
    visibility.set('hidden');
    now += 60_000;
    visibility.set('visible');
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    expect(command.writes.filter((f) => f[5] === 3).length).toBeGreaterThan(before);
    expect(session.snapshot().diagnostic.some((d) => d.step === 'watchdog')).toBe(false);
    await session.disconnect();
  });

  it('télécharge l’historique : séquence 0x2C/0x20/0x22, progression, stockage, polling suspendu', async () => {
    const row = (date: string, counter: number) =>
      `\n${date};1;2;3;4;5;6;7;8;9;10;${counter};`;
    const { session, command, memory } = makeWorld({
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 2, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => {
          emit(historyFrame(0, 0, 'Date;Event;Vol\r'));
          for (const [seq, text] of [[1, row('02/01/2026 10:00:00', 43)], [2, row('01/01/2026 10:00:00', 42)]] as const) {
            for (let chunk = 0; chunk < 50; chunk += 10) {
              emit(historyFrame(seq, chunk, chunk === 0 ? text : ';'));
            }
          }
        });
      },
    });
    await session.connect();
    await sleep(20);
    const pollWritesBefore = command.writes.filter((f) => f[5] === 3).length;
    await session.downloadHistory();
    const snap = session.snapshot();
    expect(snap.history.status).toBe('done');
    expect(snap.history.announced).toBe(2);
    expect(snap.history.receivedRows).toBe(2);
    expect(snap.history.newRows).toBe(2);
    expect(snap.history.store.rows).toHaveLength(2);
    expect(snap.history.store.rows[0]?.partial).toBe(false);
    // Node sans IndexedDB : secours localStorage, erreur visible, pas de perte.
    expect(memory.size).toBe(1);
    expect(snap.history.storageError).toContain('secours');
    // Aucune écriture de polling pendant le transfert ; reprise immédiate
    // après (au plus un cycle de polling relancé en fin de transfert).
    expect(command.writes.filter((f) => f[5] === 3).length)
      .toBeLessThanOrEqual(pollWritesBefore + 1);
    expect(command.writes.map((f) => f[5])).toContain(0x2c);
    await session.disconnect();
  });

  it('annulation : transfert arrêté, lignes partielles conservées', async () => {
    const { session } = makeWorld({
      historyInactivityMs: 5_000,
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 100, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => {
          emit(historyFrame(0, 0, 'Date;Event;Vol\r'));
          for (let chunk = 0; chunk < 50; chunk += 10) {
            emit(historyFrame(1, chunk, chunk === 0
              ? '\n02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;' : ';'));
          }
          emit(historyFrame(2, 0, '\n01/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;42;'));
        });
      },
    });
    await session.connect();
    await sleep(20);
    const downloading = session.downloadHistory();
    await sleep(200);
    expect(session.snapshot().history.status).toBe('downloading');
    session.cancelHistory();
    await downloading;
    const snap = session.snapshot();
    expect(snap.history.status).toBe('cancelled');
    expect(snap.history.store.rows.length).toBeGreaterThan(0);
    expect(snap.history.store.rows[0]?.partial).toBe(true);
    await session.disconnect();
  });

  it('flood résiduel après annulation : polling suspendu, watchdog ne coupe pas, reprise au silence', async () => {
    // Cas réel 14/12/2026 : fin anticipée, la VMI continue son flood,
    // les polls registre 3 restent sans réponse et le watchdog coupait
    // la liaison alors que des fragments arrivaient encore.
    const { session, command, telemetry } = makeWorld({
      pollIntervalMs: 30, watchdogMs: 300, historyInactivityMs: 5_000,
      historyDrainSilenceMs: 90,
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 100, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => {
          emit(historyFrame(0, 0, 'Date;Event;Vol\r'));
          for (let chunk = 0; chunk < 50; chunk += 10) {
            emit(historyFrame(1, chunk, chunk === 0
              ? '\n02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;' : ';'));
          }
        });
      },
    });
    await session.connect();
    await sleep(20);
    const downloading = session.downloadHistory();
    await sleep(100);
    session.cancelHistory();
    await downloading;
    const pollWritesAtCancel = command.writes.filter((f) => f[5] === 3).length;
    // La VMI vide encore son tampon : fragments résiduels en continu,
    // polling suspendu malgré les ticks, session toujours connectée.
    const residual = setInterval(() => {
      telemetry.emit(historyFrame(50, 0, '\n01/01/2026 10:00:00;1;'));
    }, 15);
    await sleep(220);
    clearInterval(residual);
    const during = session.snapshot();
    expect(during.status).toBe('connected');
    expect(during.statusDetail).toContain('Flood historique résiduel');
    expect(command.writes.filter((f) => f[5] === 3).length).toBe(pollWritesAtCancel);
    expect(during.diagnostic.some((d) => d.step === 'watchdog')).toBe(false);
    // Silence obtenu : le polling reprend et la session reste vivante.
    await sleep(260);
    expect(session.snapshot().status).toBe('connected');
    expect(command.writes.filter((f) => f[5] === 3).length)
      .toBeGreaterThan(pollWritesAtCancel);
    await session.disconnect();
  });

  it('flood résiduel long : drainage jusqu’au silence, aucun polling pendant le flood', async () => {
    // Régression diagnostics Alexis 15/12/2026 builds 137-141 : après
    // un transfert manuel, la borne de drainage de 20 s relançait le
    // polling pendant le flood et les registres 3/6/7 restaient muets
    // en série. Retour au comportement d’avant le build 132 : on
    // attend le silence, mesures en pause annoncées, watchdog suspendu
    // par les fragments, reprise propre ensuite.
    const { session, command, telemetry } = makeWorld({
      pollIntervalMs: 30, watchdogMs: 300, historyInactivityMs: 5_000,
      historyDrainSilenceMs: 90, historyDrainSafetyMs: 60_000,
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 100, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => {
          emit(historyFrame(0, 0, 'Date;Event;Vol\r'));
          for (let chunk = 0; chunk < 50; chunk += 10) {
            emit(historyFrame(1, chunk, chunk === 0
              ? '\n02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;' : ';'));
          }
        });
      },
    });
    await session.connect();
    await sleep(20);
    const downloading = session.downloadHistory();
    await sleep(100);
    session.cancelHistory();
    await downloading;
    const pollWritesAtCancel = command.writes.filter((f) => [3, 6, 7].includes(f[5] ?? -1)).length;
    const diagnosticAtCancel = session.snapshot().diagnostic.length;
    const residual = setInterval(() => {
      telemetry.emit(historyFrame(50, 0, '\n01/01/2026 10:00:00;1;'));
    }, 15);
    await sleep(600);
    const during = session.snapshot();
    expect(during.status).toBe('connected');
    expect(during.statusDetail).toContain('mesures directes en pause');
    expect(command.writes.filter((f) => [3, 6, 7].includes(f[5] ?? -1)).length)
      .toBe(pollWritesAtCancel);
    expect(during.diagnostic.slice(diagnosticAtCancel).some((d) => d.message.includes('pas de réponse'))).toBe(false);
    expect(during.diagnostic.some((d) => d.step === 'watchdog')).toBe(false);
    clearInterval(residual);
    await sleep(300);
    const after = session.snapshot();
    expect(after.status).toBe('connected');
    expect(command.writes.filter((f) => f[5] === 3).length)
      .toBeGreaterThan(0);
    expect(after.diagnostic.some((d) => d.message.includes('flood résiduel terminé'))).toBe(true);
    await session.disconnect();
  });

  it('flood résiduel sans fin : plafond de sécurité, pas de gel infini, état honnête', async () => {
    // Délais élargis le 26/12/2026 : avec silence 90 ms, plafond 150 ms,
    // fragments 15 ms, tick 30 ms et attente fixe 500 ms, un retard de
    // minuteur sous charge (couverture) changeait l'ordre des événements
    // et le message de plafond manquait par intermittence. Le premier
    // fragment part tout de suite, le flood reste actif pendant l'attente,
    // et le test attend la condition avec une date limite, pas un délai fixe.
    const { session, command, telemetry } = makeWorld({
      pollIntervalMs: 30, watchdogMs: 300, historyInactivityMs: 5_000,
      historyDrainSilenceMs: 250, historyDrainSafetyMs: 500, silentPoll: true,
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 100, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => {
          emit(historyFrame(0, 0, 'Date;Event;Vol\r'));
          emit(historyFrame(1, 0, '\n02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;'));
        });
      },
    });
    await session.connect();
    await sleep(20);
    const downloading = session.downloadHistory();
    await sleep(100);
    session.cancelHistory();
    await downloading;
    const pollWritesAtCancel = command.writes.filter((f) => [3, 6, 7].includes(f[5] ?? -1)).length;
    telemetry.emit(historyFrame(50, 0, '\n01/01/2026 10:00:00;1;'));
    const residual = setInterval(() => {
      telemetry.emit(historyFrame(50, 0, '\n01/01/2026 10:00:00;1;'));
    }, 15);
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline
      && !session.snapshot().diagnostic.some((d) => d.message.includes('plafond de sécurité de drainage'))) {
      await sleep(25);
    }
    clearInterval(residual);
    const snap = session.snapshot();
    expect(command.writes.filter((f) => [3, 6, 7].includes(f[5] ?? -1)).length)
      .toBeGreaterThan(pollWritesAtCancel);
    expect(snap.diagnostic.some((d) => d.message.includes('plafond de sécurité de drainage'))).toBe(true);
    expect(snap.statusDetail).toContain('mesures directes en pause');
    await session.disconnect();
  });

  it('régression 747/824 : un flot de trames invalides ne prolonge pas le transfert', async () => {
    let invalidTimer: ReturnType<typeof setInterval> | null = null;
    const { session } = makeWorld({
      historyInactivityMs: 5_000,
      historyNoLineMs: 150,
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 10, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => {
          emit(historyFrame(0, 0, 'Date;Event;Vol\r'));
          for (let chunk = 0; chunk < 50; chunk += 10) {
            emit(historyFrame(1, chunk, chunk === 0
              ? '\n02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;' : ';'));
          }
          // Trames corrompues en continu : elles réarmaient l'inactivité.
          invalidTimer = setInterval(() => emit(new Uint8Array([1, 2, 3])), 20);
        });
      },
    });
    await session.connect();
    await sleep(20);
    await session.downloadHistory();
    if (invalidTimer) clearInterval(invalidTimer);
    const snap = session.snapshot();
    expect(snap.history.status).toBe('done');
    expect(snap.history.receivedRows).toBe(1);
    expect(snap.history.store.rows).toHaveLength(1);
    expect(snap.history.message).toContain('incident(s) de réception');
    expect(snap.history.message).toContain('tampon VMI annoncé : 10 emplacements');
    expect(snap.history.message).not.toContain('non reçue(s)');
    expect(snap.diagnostic.some((d) => d.message.includes('aucune nouvelle ligne utile'))).toBe(true);
    await session.disconnect();
  });

  it('arrêt à la borne : 3 lignes connues certifiées consécutives', async () => {
    const line = (date: string, counter: number) =>
      `${date};1;2;3;4;5;6;7;8;9;10;${counter};`;
    const known = [
      line('03/01/2026 10:00:00', 44),
      line('02/01/2026 10:00:00', 43),
      line('01/01/2026 10:00:00', 42),
    ];
    const { session } = makeWorld({
      historyInactivityMs: 5_000,
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 10, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => {
          emit(historyFrame(0, 0, 'Date;Event;Vol\r'));
          const rows = [
            line('04/01/2026 10:00:00', 45), // nouvelle
            ...known, // recouvrement
            line('31/12/2025 10:00:00', 41), // ne doit pas être reçue
          ];
          rows.forEach((text, i) => {
            for (let chunk = 0; chunk < 50; chunk += 10) {
              emit(historyFrame(i + 1, chunk, chunk === 0 ? `\n${text}` : ';'));
            }
          });
        });
      },
    });
    await session.connect();
    await sleep(20);
    // Historique local préexistant explicitement certifié : la borne
    // s'arme. Le segment borné avec partielles est couvert dans
    // history-transfer.test.
    await session.restoreHistoryLines(
      known.map((line) => ({ line, partial: false })), 'Date;Event;Vol');
    await session.downloadHistory();
    const snap = session.snapshot();
    expect(snap.history.status).toBe('done');
    expect(snap.history.receivedRows).toBe(4); // 1 nouvelle + 3 connues, arrêt
    expect(snap.history.newRows).toBe(1);
    expect(snap.history.store.rows).toHaveLength(4);
    expect(snap.diagnostic.some((d) => d.message.includes('arrêt à la borne'))).toBe(true);
    await session.disconnect();
  });

  it('régression flood résiduel : en-tête manqué, lignes datées assemblées quand même', async () => {
    const { session, telemetry } = makeWorld({
      historyInactivityMs: 120,
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 2, 0, 0, 0])));
        if (frame[5] === 0x22) queueMicrotask(() => {
          // Pas d'en-tête CSV (manqué dans le flood résiduel) : les lignes
          // datées doivent être assemblées, pas jetées en silence.
          for (const [seq, text] of [[7, '\n02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;'],
            [8, '\n01/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;42;']] as const) {
            for (let chunk = 0; chunk < 50; chunk += 10) {
              emit(historyFrame(seq, chunk, chunk === 0 ? text : ';'));
            }
          }
        });
      },
    });
    await session.connect();
    await sleep(20);
    // Fragments résiduels d'un transfert annulé, avant le nouveau départ.
    telemetry.emit(historyFrame(3, 0, '\n03/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;44;'));
    await session.downloadHistory();
    const snap = session.snapshot();
    expect(snap.history.status).toBe('done');
    expect(snap.history.receivedRows).toBe(2);
    expect(snap.history.store.rows).toHaveLength(2);
    expect(snap.diagnostic.some((d) => d.message.includes('drainage'))).toBe(true);
    await session.disconnect();
  });

  it('wake lock : tenu dès la connexion et après le transfert (session vivante), libéré à la déconnexion', async () => {
    const sentinels: (WakeLockSentinelLike & { releaseCalls: number })[] = [];
    const wakeLock: WakeLockLike = {
      async request() {
        const listeners = new Set<() => void>();
        const sentinel = {
          released: false, releaseCalls: 0,
          async release() { this.releaseCalls++; this.released = true; listeners.forEach((l) => { l(); }); },
          addEventListener(_t: 'release', l: () => void) { listeners.add(l); },
          removeEventListener(_t: 'release', l: () => void) { listeners.delete(l); },
        };
        sentinels.push(sentinel);
        return sentinel;
      },
    };
    let floods = 0;
    const { session } = makeWorld({
      wakeLock,
      historyInactivityMs: 5_000,
      historyResponder: (frame, emit) => {
        if (frame[5] === 0x2c) queueMicrotask(() => emit(notificationFrame(0x50, new Array(15).fill(0))));
        if (frame[5] === 0x20) queueMicrotask(() => emit(notificationFrame(0x04, [0x02, 1, 0, 0, 0])));
        // Second transfert : flood sans fin, pour tester l'annulation.
        if (frame[5] === 0x22 && ++floods > 1) return;
        if (frame[5] === 0x22) queueMicrotask(() => {
          emit(historyFrame(0, 0, 'Date;Event;Vol\r'));
          for (let chunk = 0; chunk < 50; chunk += 10) {
            emit(historyFrame(1, chunk, chunk === 0
              ? '\n02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;' : ';'));
          }
        });
      },
    });
    await session.connect();
    await sleep(20);
    expect(session.snapshot().wakeLockSupported).toBe(true);
    expect(session.snapshot().wakeLockHeld).toBe(true);
    expect(session.snapshot().diagnostic.some((d) => d.step === 'wake-lock'
      && d.message.includes('tenu'))).toBe(true);

    await session.downloadHistory();
    expect(session.snapshot().history.status).toBe('done');
    // Session toujours vivante après transfert : écran maintenu (13/12/2026).
    expect(session.snapshot().wakeLockHeld).toBe(true);
    expect(sentinels[0]?.releaseCalls).toBe(0);

    const downloading = session.downloadHistory();
    await sleep(30);
    expect(session.snapshot().wakeLockHeld).toBe(true);
    session.cancelHistory();
    await downloading;
    expect(session.snapshot().wakeLockHeld).toBe(true);

    await session.disconnect();
    expect(session.snapshot().wakeLockHeld).toBe(false);
  });

  it('wake lock refusé : session et transfert sans maintien d’écran, échec silencieux', async () => {
    const wakeLock: WakeLockLike = {
      async request() { throw Object.assign(new Error('refusé'), { name: 'NotAllowedError' }); },
    };
    const { session } = makeWorld({ wakeLock });
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('connected');
    expect(snap.wakeLockHeld).toBe(false);
    expect(snap.diagnostic.some((d) => d.step === 'wake-lock'
      && d.message.includes('silencieux'))).toBe(true);
    await session.disconnect();
  });

  it('fraîcheur par flux et filtre anti-saut sur les trames salon/sondes', async () => {
    const { session, command } = makeWorld();
    await session.connect();
    await sleep(20);
    // Le polling a répondu state : seul ce flux est horodaté.
    let snap = session.snapshot();
    expect(snap.data.stateAt).toBeTypeOf('number');
    expect(snap.data.roomAt).toBeUndefined();
    expect(snap.data.probesAt).toBeUndefined();

    const roomFrame = (temperature: number, humidity: number): Uint8Array => {
      const payload = new Array<number>(9).fill(0);
      payload[5] = 0x03; payload[6] = temperature; payload[8] = humidity;
      return notificationFrame(0x02, payload);
    };
    command.emit(roomFrame(20, 45));
    snap = session.snapshot();
    expect(snap.data.room).toMatchObject({ temperature: 20, humidity: 45 });
    expect(snap.data.roomAt).toBeTypeOf('number');
    expect(snap.data.roomAcceptedAt).toBeTypeOf('number');
    const acceptedAt = snap.data.roomAcceptedAt;
    expect(snap.data.rejected).toEqual([]);

    // Saut isolé : affichage inchangé, brute signalée, flux toujours vivant.
    command.emit(roomFrame(38, 45));
    snap = session.snapshot();
    expect(snap.data.room?.temperature).toBe(20);
    expect(snap.data.roomAcceptedAt).toBe(acceptedAt);
    expect(snap.data.rejected).toEqual([
      expect.objectContaining({ field: 'roomTemperature', rawValue: 38, acceptedValue: 20 }),
    ]);

    // Variation durable confirmée : acceptée, signalement effacé.
    command.emit(roomFrame(37, 46));
    snap = session.snapshot();
    expect(snap.data.room).toMatchObject({ temperature: 37, humidity: 46 });
    expect(snap.data.rejected).toEqual([]);

    const probesPayload = new Array<number>(9).fill(0);
    probesPayload[1] = 30; probesPayload[3] = 40;
    probesPayload[5] = 1; // localisation seconde sonde
    probesPayload[6] = 5; probesPayload[8] = 80;
    command.emit(notificationFrame(0x03, probesPayload));
    snap = session.snapshot();
    expect(snap.data.probes?.first.reading).toMatchObject({ temperature: 30, humidity: 40 });
    expect(snap.data.probes?.second.reading).toMatchObject({ temperature: 5, humidity: 80 });
    expect(snap.data.probesAt).toBeTypeOf('number');
    expect(snap.data.incomingAcceptedAt).toBeTypeOf('number');
    await session.disconnect();
  });
});
