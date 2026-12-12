import { describe, expect, it } from 'vitest';
import { VmiBleSession } from './session';
import type { BleCharacteristic, BleDevice, BleValueEvent, BluetoothLike, LockManagerLike } from './types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeChar implements BleCharacteristic {
  uuid: string | undefined;
  properties = { notify: true, indicate: false, read: true, write: true, writeWithoutResponse: false };
  readCalls = 0;
  listeners = new Set<(e: BleValueEvent) => void>();
  writes: Uint8Array[] = [];
  startCalls = 0;
  stopCalls = 0;
  constructor(private opts: {
    hangNotifications?: boolean; hangTimes?: number; rejectNotifications?: boolean;
    onWrite?: (f: Uint8Array) => void; label?: string; order?: string[];
    uuid?: string; indicateOnly?: boolean; emitOnStart?: boolean;
    cccdValue?: number | undefined; cccdHang?: boolean | undefined; cccdReject?: boolean | undefined;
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
    return this;
  }
  cccdReads = 0;
  async getDescriptor(_uuid: string | number) {
    this.cccdReads++;
    const opts = this.opts;
    return {
      uuid: '00002902-0000-1000-8000-00805f9b0131',
      async readValue(): Promise<DataView> {
        if (opts.cccdReject) throw new Error('CCCD illisible');
        if (opts.cccdHang) return new Promise<DataView>(() => { /* pendante */ });
        const buf = new ArrayBuffer(2);
        new DataView(buf).setUint16(0, opts.cccdValue ?? 0, true);
        return new DataView(buf);
      },
    };
  }
  async stopNotifications(): Promise<BleCharacteristic> {
    this.stopCalls++;
    if (this.opts.stopReject) throw new Error('stop refusé');
    if (this.opts.stopHang) return new Promise<BleCharacteristic>(() => { /* pendante */ });
    return this;
  }
  async writeValueWithResponse(value: BufferSource): Promise<void> {
    const frame = new Uint8Array(value as ArrayBuffer);
    this.writes.push(frame);
    this.opts.onWrite?.(frame);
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

interface ExtraSpec {
  service: 'command' | 'telemetry'; uuid: string; label: string;
  hang?: boolean; reject?: boolean; indicateOnly?: boolean; emitOnStart?: boolean;
}

function makeWorld(opts: {
  telemetryHangs?: boolean; telemetryHangTimes?: number; telemetryRejects?: boolean;
  lockAvailable?: boolean; withLocks?: boolean; serviceNotFoundTimes?: number;
  extras?: ExtraSpec[];
  telemetryCccdValue?: number; telemetryCccdHang?: boolean; telemetryCccdReject?: boolean;
  stopHang?: boolean; telemetryHangFromCall?: number;
} = {}) {
  const order: string[] = [];
  const telemetry = new FakeChar({
    uuid: '0003caa2-0000-1000-8000-00805f9b0131',
    hangNotifications: opts.telemetryHangs ?? false,
    hangTimes: opts.telemetryHangTimes ?? 0,
    rejectNotifications: opts.telemetryRejects ?? false,
    label: 'telemetry', order,
    cccdValue: opts.telemetryCccdValue, cccdHang: opts.telemetryCccdHang,
    cccdReject: opts.telemetryCccdReject, stopHang: opts.stopHang,
    hangFromCall: opts.telemetryHangFromCall,
  });
  const command = new FakeChar({
    uuid: '0003cbb1-0000-1000-8000-00805f9b0131',
    label: 'command', order, stopHang: opts.stopHang,
    onWrite: (frame) => { if (frame[5] === 3) queueMicrotask(() => command.emit(stateFrame())); },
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
  let serviceCalls = 0; let fullDiscoveryCalls = 0;
  const disconnectListeners = new Set<() => void>();
  const device: BleDevice = {
    id: 'vmi-1', name: 'VMI Purevent',
    gatt: {
      connected: false,
      async connect() { this.connected = true; return this; },
      disconnect() {
        this.connected = false;
        queueMicrotask(() => disconnectListeners.forEach((l) => l()));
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
  const session = new VmiBleSession({
    bluetooth,
    locks: opts.withLocks === false ? null : locks,
    timeouts: {
      telemetryNotificationsMs: 30, commandNotificationsMs: 30, responseMs: 50,
      pollIntervalMs: 10_000, watchdogMs: 60_000, disconnectMs: 200,
      retryDelayMs: 10, retryLongDelayMs: 10, preNotificationDelayMs: 1, settleAfterConnectMs: 1,
      extraNotificationsMs: 30,
      postDisconnectCooldownMs: 20, cccdReadMs: 20, stopNotificationsMs: 20,
    },
  });
  return { session, command, telemetry, extras, device, order, fullDiscoveryCalls: () => fullDiscoveryCalls, isLockHeld: () => lockHeld, requestDeviceCalls: () => requestDeviceCalls };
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
    expect(telemetry.startCalls).toBe(3);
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
    const { session, fullDiscoveryCalls } = makeWorld({ telemetryHangTimes: 2 });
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
    expect(inventory).toHaveLength(4);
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
    expect(extras[0]!.char.startCalls).toBe(3);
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

  it('lecture CCCD journalisée avant abonnement (valeur déjà à 1 visible)', async () => {
    const { session, telemetry } = makeWorld({ telemetryCccdValue: 1 });
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('connected');
    expect(telemetry.cccdReads).toBe(1);
    expect(snap.diagnostic.some((d) => d.step === 'cccd.telemetry'
      && d.message.includes('CCCD=0x0001') && d.message.includes('notify=oui'))).toBe(true);
    expect(snap.diagnostic.some((d) => d.step === 'cccd.command'
      && d.message.includes('CCCD=0x0000'))).toBe(true);
    expect(snap.diagnostic.some((d) => d.message.includes('session réussie n°1'))).toBe(true);
    await session.disconnect();
  });

  it('lecture CCCD rejetée franchement -> journalisée, connexion normale', async () => {
    const { session } = makeWorld({ telemetryCccdReject: true });
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    expect(session.snapshot().diagnostic.some((d) => d.step === 'cccd.telemetry'
      && d.message.includes('ignorée'))).toBe(true);
    await session.disconnect();
  });

  it('lecture CCCD pendante -> abandon borné sans startNotifications, verrou libéré', async () => {
    const { session, telemetry, device, isLockHeld } = makeWorld({ telemetryCccdHang: true });
    await session.connect();
    const snap = session.snapshot();
    expect(snap.status).toBe('error');
    expect(snap.lastError).toContain('3 tentatives');
    expect(telemetry.cccdReads).toBe(3);
    expect(telemetry.startCalls).toBe(0); // file possiblement bloquée : pas d’enchaînement
    expect(device.gatt?.connected).toBe(false);
    await sleep(0);
    expect(isLockHeld()).toBe(false);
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
