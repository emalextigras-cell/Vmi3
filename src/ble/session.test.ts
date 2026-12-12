import { describe, expect, it } from 'vitest';
import { VmiBleSession } from './session';
import type { BleCharacteristic, BleDevice, BleValueEvent, BluetoothLike, LockManagerLike } from './types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeChar implements BleCharacteristic {
  properties = { notify: true, indicate: false };
  listeners = new Set<(e: BleValueEvent) => void>();
  writes: Uint8Array[] = [];
  constructor(private opts: { hangNotifications?: boolean; onWrite?: (f: Uint8Array) => void } = {}) {}
  async startNotifications(): Promise<BleCharacteristic> {
    if (this.opts.hangNotifications) return new Promise(() => { /* bloque comme sur le terrain */ });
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

function makeWorld(opts: { telemetryHangs?: boolean; lockAvailable?: boolean; withLocks?: boolean } = {}) {
  const telemetry = new FakeChar({ hangNotifications: opts.telemetryHangs ?? false });
  const command = new FakeChar({
    onWrite: (frame) => { if (frame[5] === 3) queueMicrotask(() => command.emit(stateFrame())); },
  });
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
        return { async getCharacteristic() { return uuid.includes('cbbb') ? command : telemetry; } };
      },
    },
    addEventListener(_t, l) { disconnectListeners.add(l); },
    removeEventListener(_t, l) { disconnectListeners.delete(l); },
  };
  const bluetooth: BluetoothLike = { async requestDevice() { return device; } };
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
    },
  });
  return { session, command, telemetry, device, isLockHeld: () => lockHeld };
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

  it('télémétrie bloquée -> mode dégradé, session vivante (cas réel Vmi2)', async () => {
    const { session } = makeWorld({ telemetryHangs: true });
    await session.connect();
    await sleep(20);
    const snap = session.snapshot();
    expect(snap.status).toBe('degraded');
    expect(snap.degradedReasons.join(' ')).toContain('télémétrie');
    expect(snap.data.state?.volume).toBe(100); // polling commande fonctionne
    expect(snap.diagnostic.some((d) => d.step === 'notifications.telemetry' && d.errorName === 'TimeoutError')).toBe(true);
    await session.disconnect();
    expect(session.snapshot().status).toBe('idle');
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
