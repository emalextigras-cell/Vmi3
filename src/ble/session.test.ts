import { describe, expect, it } from 'vitest';
import { VmiBleSession } from './session';
import type { BleCharacteristic, BleDevice, BleValueEvent, BluetoothLike, LockManagerLike } from './types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeChar implements BleCharacteristic {
  properties = { notify: true, indicate: false, read: true };
  readCalls = 0;
  listeners = new Set<(e: BleValueEvent) => void>();
  writes: Uint8Array[] = [];
  startCalls = 0;
  stopCalls = 0;
  constructor(private opts: {
    hangNotifications?: boolean; hangTimes?: number; rejectNotifications?: boolean;
    onWrite?: (f: Uint8Array) => void; label?: string; order?: string[];
  } = {}) {}
  async readValue(): Promise<DataView> { this.readCalls++; return new DataView(new ArrayBuffer(1)); }
  async startNotifications(): Promise<BleCharacteristic> {
    this.startCalls++;
    this.opts.order?.push(this.opts.label ?? '?');
    if (this.opts.rejectNotifications) throw new Error('notifications refusées');
    if (this.opts.hangNotifications || this.startCalls <= (this.opts.hangTimes ?? 0)) {
      return new Promise(() => { /* pendante comme sur le terrain */ });
    }
    return this;
  }
  async stopNotifications(): Promise<BleCharacteristic> {
    this.stopCalls++;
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

function makeWorld(opts: {
  telemetryHangs?: boolean; telemetryHangTimes?: number; telemetryRejects?: boolean;
  lockAvailable?: boolean; withLocks?: boolean; serviceNotFoundTimes?: number;
} = {}) {
  const order: string[] = [];
  const telemetry = new FakeChar({
    hangNotifications: opts.telemetryHangs ?? false,
    hangTimes: opts.telemetryHangTimes ?? 0,
    rejectNotifications: opts.telemetryRejects ?? false,
    label: 'telemetry', order,
  });
  const command = new FakeChar({
    label: 'command', order,
    onWrite: (frame) => { if (frame[5] === 3) queueMicrotask(() => command.emit(stateFrame())); },
  });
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
        return { uuid, async getCharacteristic() { return uuid.includes('cbbb') ? command : telemetry; } };
      },
      async getPrimaryServices() {
        fullDiscoveryCalls++;
        return [
          { uuid: '0003cbbb-0000-1000-8000-00805f9b0131', async getCharacteristic() { return command; } },
          { uuid: '0003cab5-0000-1000-8000-00805f9b0131', async getCharacteristic() { return telemetry; } },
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
      postDisconnectCooldownMs: 20,
    },
  });
  return { session, command, telemetry, device, order, fullDiscoveryCalls: () => fullDiscoveryCalls, isLockHeld: () => lockHeld, requestDeviceCalls: () => requestDeviceCalls };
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

  it('déconnexion directe sans stopNotifications, reconnexion sur appareil réutilisé après stabilisation', async () => {
    const { session, telemetry, command, isLockHeld, requestDeviceCalls } = makeWorld();
    await session.connect();
    await sleep(20);
    expect(session.snapshot().status).toBe('connected');
    expect(requestDeviceCalls()).toBe(1);
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
    expect(telemetry.stopCalls).toBe(0); // simple gatt.disconnect(), comme Vmi2
    expect(command.stopCalls).toBe(0);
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
});
