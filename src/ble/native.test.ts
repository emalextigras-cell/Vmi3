import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAR_COMMAND, CHAR_TELEMETRY, SERVICE_COMMAND, SERVICE_TELEMETRY } from '../protocol/vmi';
import type { BleCharacteristic, BleDevice, BleServer } from './types';

/**
 * Tests de l'adaptateur natif (chemin de production APK) : BleClient est
 * mocké, aucun plugin Capacitor réel n'est chargé. On verrouille surtout
 * la sérialisation connexion/déconnexion et la génération anti-liaison
 * fantôme, qui protègent contre les états coincés observés sur le terrain.
 */
const client = vi.hoisted(() => ({
  initialize: vi.fn(),
  isEnabled: vi.fn(),
  requestEnable: vi.fn(),
  requestDevice: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  discoverServices: vi.fn(),
  getServices: vi.fn(),
  startNotifications: vi.fn(),
  stopNotifications: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  writeWithoutResponse: vi.fn(),
}));

vi.mock('@capacitor-community/bluetooth-le', () => ({ BleClient: client }));

import { NativeBluetooth, nativeLocks } from './native';

const DEVICE_ID = 'AA:BB:CC:DD:EE:FF';

const props = (over: Partial<Record<string, boolean>> = {}) => ({
  broadcast: false, read: false, writeWithoutResponse: false, write: false,
  notify: false, indicate: false, authenticatedSignedWrites: false, ...over,
});

const rawServices = () => [
  {
    uuid: SERVICE_COMMAND,
    characteristics: [{
      uuid: CHAR_COMMAND,
      properties: props({ notify: true, read: true, write: true, writeWithoutResponse: true }),
      descriptors: [],
    }],
  },
  {
    uuid: SERVICE_TELEMETRY,
    characteristics: [{
      uuid: CHAR_TELEMETRY,
      properties: props({ notify: true, read: true }),
      descriptors: [],
    }],
  },
];

const flush = () => new Promise((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Appareil sélectionné via le dialogue natif (mocks par défaut). */
async function makeDevice(): Promise<BleDevice> {
  const bt = new NativeBluetooth();
  return bt.requestDevice({
    filters: [{ services: [SERVICE_COMMAND] }],
    optionalServices: [SERVICE_TELEMETRY],
  });
}

function gatt(device: BleDevice): BleServer {
  if (!device.gatt) throw new Error('gatt absent');
  return device.gatt;
}

/** Caractéristique native : expose `value` comme Web Bluetooth. */
type NativeChar = BleCharacteristic & { value?: DataView | undefined };

/** Appareil connecté, service commande découvert, caractéristique commande. */
async function connectedChar(): Promise<{ device: BleDevice; char: NativeChar }> {
  const device = await makeDevice();
  await gatt(device).connect();
  const service = await gatt(device).getPrimaryService(SERVICE_COMMAND);
  const char = await service.getCharacteristic(CHAR_COMMAND);
  return { device, char };
}

/** Callback de déconnexion spontanée passé au n-ième BleClient.connect. */
function disconnectCallback(call = 0): () => void {
  return client.connect.mock.calls[call]![1] as () => void;
}

/** Callback de notification passé au n-ième startNotifications. */
function notifyCallback(call = 0): (v: DataView) => void {
  return client.startNotifications.mock.calls[call]![3] as (v: DataView) => void;
}

beforeEach(() => {
  vi.resetAllMocks();
  client.initialize.mockResolvedValue(undefined);
  client.isEnabled.mockResolvedValue(true);
  client.requestEnable.mockResolvedValue(undefined);
  client.requestDevice.mockResolvedValue({ deviceId: DEVICE_ID, name: 'VisionAir' });
  client.connect.mockResolvedValue(undefined);
  client.disconnect.mockResolvedValue(undefined);
  client.discoverServices.mockResolvedValue(undefined);
  client.getServices.mockImplementation(async () => rawServices());
  client.startNotifications.mockResolvedValue(undefined);
  client.stopNotifications.mockResolvedValue(undefined);
  client.read.mockResolvedValue(new DataView(new Uint8Array([0xa5, 0xb6]).buffer));
  client.write.mockResolvedValue(undefined);
  client.writeWithoutResponse.mockResolvedValue(undefined);
});

describe('NativeBluetooth.requestDevice', () => {
  it('initialise une fois, filtre sur les services demandés, renvoie id/nom/gatt', async () => {
    const bt = new NativeBluetooth();
    expect(bt.native).toBe(true);
    const device = await bt.requestDevice({
      filters: [{ services: [SERVICE_COMMAND] }, { namePrefix: 'Vision' }],
      optionalServices: [SERVICE_TELEMETRY],
    });
    expect(client.initialize).toHaveBeenCalledTimes(1);
    expect(client.initialize).toHaveBeenCalledWith({ androidNeverForLocation: true });
    expect(client.requestEnable).not.toHaveBeenCalled();
    expect(client.requestDevice).toHaveBeenCalledWith({
      services: [SERVICE_COMMAND], optionalServices: [SERVICE_TELEMETRY],
    });
    expect(device.id).toBe(DEVICE_ID);
    expect(device.name).toBe('VisionAir');
    expect(device.gatt?.connected).toBe(false);

    await bt.requestDevice({ filters: [], optionalServices: [] });
    expect(client.initialize).toHaveBeenCalledTimes(1); // pas de ré-initialisation
  });

  it('sans filtre : services VMI par défaut (commande + télémétrie)', async () => {
    const bt = new NativeBluetooth();
    await bt.requestDevice({ filters: [{ namePrefix: 'Vision' }], optionalServices: [] });
    expect(client.requestDevice).toHaveBeenCalledWith({
      services: [SERVICE_COMMAND],
      optionalServices: [SERVICE_COMMAND, SERVICE_TELEMETRY],
    });
  });

  it('Bluetooth éteint : requestEnable avant le dialogue de sélection', async () => {
    client.isEnabled.mockResolvedValue(false);
    await makeDevice();
    expect(client.requestEnable).toHaveBeenCalledTimes(1);
    const enableOrder = client.requestEnable.mock.invocationCallOrder[0]!;
    const selectOrder = client.requestDevice.mock.invocationCallOrder[0]!;
    expect(enableOrder).toBeLessThan(selectOrder);
  });

  it('refus d\'activation : erreur propagée, pas de sélection', async () => {
    client.isEnabled.mockResolvedValue(false);
    client.requestEnable.mockRejectedValue(new Error('refusé par l\'utilisateur'));
    await expect(makeDevice()).rejects.toThrow('refusé');
    expect(client.requestDevice).not.toHaveBeenCalled();
  });

  it('échec d\'initialisation : propagé et réessayable (pas marqué initialisé)', async () => {
    const bt = new NativeBluetooth();
    client.initialize.mockRejectedValueOnce(new Error('plugin absent'));
    await expect(bt.requestDevice({ filters: [], optionalServices: [] }))
      .rejects.toThrow('plugin absent');
    const device = await bt.requestDevice({ filters: [], optionalServices: [] });
    expect(client.initialize).toHaveBeenCalledTimes(2);
    expect(device.id).toBe(DEVICE_ID);
  });

  it('annulation du dialogue de sélection : erreur propagée', async () => {
    client.requestDevice.mockRejectedValue(
      Object.assign(new Error('cancelled'), { name: 'NotFoundError' }),
    );
    await expect(makeDevice()).rejects.toMatchObject({ name: 'NotFoundError' });
  });
});

describe('NativeServer connexion / déconnexion', () => {
  it('connect : connecté, renvoie le serveur, callback de coupure enregistré', async () => {
    const device = await makeDevice();
    const server = await gatt(device).connect();
    expect(server).toBe(device.gatt);
    expect(server.connected).toBe(true);
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.connect.mock.calls[0]![0]).toBe(DEVICE_ID);
    expect(typeof client.connect.mock.calls[0]![1]).toBe('function');
  });

  it('coupure spontanée : connected=false, événement émis, services invalidés', async () => {
    const device = await makeDevice();
    const events: string[] = [];
    device.addEventListener('gattserverdisconnected', () => events.push('down'));
    await gatt(device).connect();
    await gatt(device).getPrimaryService(SERVICE_COMMAND);
    expect(client.discoverServices).toHaveBeenCalledTimes(1);

    disconnectCallback()();
    expect(gatt(device).connected).toBe(false);
    expect(events).toEqual(['down']);

    // Reconnexion : la découverte repart de zéro (cache services vidé).
    await gatt(device).connect();
    await gatt(device).getPrimaryService(SERVICE_COMMAND);
    expect(client.discoverServices).toHaveBeenCalledTimes(2);
  });

  it('disconnect manuel : événement émis une fois, callback tardif ignoré', async () => {
    const device = await makeDevice();
    let events = 0;
    const listener = () => { events++; };
    device.addEventListener('gattserverdisconnected', listener);
    await gatt(device).connect();
    const stale = disconnectCallback();

    gatt(device).disconnect();
    expect(gatt(device).connected).toBe(false);
    expect(client.disconnect).toHaveBeenCalledWith(DEVICE_ID);
    expect(events).toBe(1);

    stale(); // Android signale aussi la coupure : pas de doublon
    expect(events).toBe(1);

    device.removeEventListener('gattserverdisconnected', listener);
    await gatt(device).connect();
    gatt(device).disconnect();
    expect(events).toBe(1); // listener retiré
  });

  it('disconnect sans connexion : pas d\'événement, fermeture quand même demandée', async () => {
    const device = await makeDevice();
    let events = 0;
    device.addEventListener('gattserverdisconnected', () => { events++; });
    gatt(device).disconnect();
    await flush();
    expect(events).toBe(0);
    expect(client.disconnect).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('échec de BleClient.disconnect avalé : la reconnexion reste possible', async () => {
    const device = await makeDevice();
    await gatt(device).connect();
    client.disconnect.mockRejectedValueOnce(new Error('déjà fermé'));
    gatt(device).disconnect(); // ne lève pas (synchrone, type Web Bluetooth)
    await gatt(device).connect();
    expect(gatt(device).connected).toBe(true);
  });

  it('échec de connexion : erreur propagée, reste déconnecté', async () => {
    const device = await makeDevice();
    client.connect.mockRejectedValueOnce(new Error('timeout GATT'));
    await expect(gatt(device).connect()).rejects.toThrow('timeout GATT');
    expect(gatt(device).connected).toBe(false);
    await gatt(device).connect(); // réessai possible
    expect(gatt(device).connected).toBe(true);
  });

  it('sérialisation : connect attend la fin du disconnect précédent', async () => {
    const device = await makeDevice();
    await gatt(device).connect();
    const pending = deferred<void>();
    client.disconnect.mockReturnValueOnce(pending.promise);
    gatt(device).disconnect();

    const reconnecting = gatt(device).connect();
    await flush();
    expect(client.connect).toHaveBeenCalledTimes(1); // pas encore relancé

    pending.resolve(undefined);
    await reconnecting;
    expect(client.connect).toHaveBeenCalledTimes(2);
    expect(gatt(device).connected).toBe(true);
  });

  it('anti-liaison fantôme : connect abandonné pendant l\'attente est refermé', async () => {
    const device = await makeDevice();
    let events = 0;
    device.addEventListener('gattserverdisconnected', () => { events++; });
    const pending = deferred<void>();
    client.connect.mockReturnValueOnce(pending.promise);

    const connecting = gatt(device).connect();
    await flush(); // BleClient.connect en cours
    gatt(device).disconnect(); // abandon (timeout session) : génération++
    pending.resolve(undefined); // la liaison s'établit malgré tout, trop tard

    await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
    expect(gatt(device).connected).toBe(false);
    // disconnect manuel + fermeture de la liaison fantôme
    expect(client.disconnect).toHaveBeenCalledTimes(2);
    expect(events).toBe(0); // jamais été connecté : pas d'événement
  });

  it('callback d\'une ancienne génération : ne tue pas la nouvelle connexion', async () => {
    const device = await makeDevice();
    let events = 0;
    device.addEventListener('gattserverdisconnected', () => { events++; });
    await gatt(device).connect();
    const stale = disconnectCallback(0);
    gatt(device).disconnect();
    await gatt(device).connect();
    expect(events).toBe(1);

    stale(); // coupure de l'ancienne liaison, signalée en retard
    expect(gatt(device).connected).toBe(true);
    expect(events).toBe(1);

    disconnectCallback(1)(); // vraie coupure de la liaison courante
    expect(gatt(device).connected).toBe(false);
    expect(events).toBe(2);
  });
});

describe('NativeServer découverte des services', () => {
  it('discoverServices avant getServices, résultat mis en cache, UUID insensible à la casse', async () => {
    const device = await makeDevice();
    await gatt(device).connect();
    const service = await gatt(device).getPrimaryService(SERVICE_COMMAND.toUpperCase());
    expect(service.uuid).toBe(SERVICE_COMMAND);
    expect(client.discoverServices.mock.invocationCallOrder[0]!)
      .toBeLessThan(client.getServices.mock.invocationCallOrder[0]!);

    await gatt(device).getPrimaryService(SERVICE_TELEMETRY);
    await gatt(device).getPrimaryServices!();
    expect(client.discoverServices).toHaveBeenCalledTimes(1);
    expect(client.getServices).toHaveBeenCalledTimes(1);
  });

  it('cache GATT vide juste après connect : re-découverte puis lecture', async () => {
    const device = await makeDevice();
    await gatt(device).connect();
    client.getServices
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(rawServices());
    const service = await gatt(device).getPrimaryService(SERVICE_COMMAND);
    expect(service.uuid).toBe(SERVICE_COMMAND);
    expect(client.discoverServices).toHaveBeenCalledTimes(2);
    expect(client.getServices).toHaveBeenCalledTimes(2);
  });

  it('service absent (cache vide persistant ou UUID inconnu) : NotFoundError', async () => {
    const device = await makeDevice();
    await gatt(device).connect();
    await expect(gatt(device).getPrimaryService('0000180d-0000-1000-8000-00805f9b34fb'))
      .rejects.toMatchObject({ name: 'NotFoundError' });

    const device2 = await makeDevice();
    await gatt(device2).connect();
    client.getServices.mockResolvedValue([]);
    await expect(gatt(device2).getPrimaryService(SERVICE_COMMAND))
      .rejects.toMatchObject({ name: 'NotFoundError' });
    expect(await gatt(device2).getPrimaryServices!()).toEqual([]);
  });

  it('échec de découverte : propagé, réessai possible (rien en cache)', async () => {
    const device = await makeDevice();
    await gatt(device).connect();
    client.discoverServices.mockRejectedValueOnce(new Error('discovery failed'));
    await expect(gatt(device).getPrimaryService(SERVICE_COMMAND))
      .rejects.toThrow('discovery failed');
    const service = await gatt(device).getPrimaryService(SERVICE_COMMAND);
    expect(service.uuid).toBe(SERVICE_COMMAND);
  });

  it('propriétés des caractéristiques mappées depuis le plugin', async () => {
    const { char } = await connectedChar();
    expect(char.uuid).toBe(CHAR_COMMAND);
    expect(char.properties).toEqual({
      notify: true, indicate: false, read: true, write: true, writeWithoutResponse: true,
    });
  });
});

describe('NativeCharacteristic', () => {
  it('getCharacteristic insensible à la casse, inconnu : NotFoundError', async () => {
    const device = await makeDevice();
    await gatt(device).connect();
    const service = await gatt(device).getPrimaryService(SERVICE_TELEMETRY);
    const char = await service.getCharacteristic(CHAR_TELEMETRY.toUpperCase());
    expect(char.uuid).toBe(CHAR_TELEMETRY);
    await expect(service.getCharacteristic(CHAR_COMMAND))
      .rejects.toMatchObject({ name: 'NotFoundError' });
    const all = await service.getCharacteristics!();
    expect(all).toHaveLength(1);
    all.pop();
    expect(await service.getCharacteristics!()).toHaveLength(1); // copie, pas l'interne
  });

  it('notifications : démarrage idempotent, émission aux listeners, retrait', async () => {
    const { char } = await connectedChar();
    const seen: number[] = [];
    const listener = (e: { target: { value?: DataView | undefined } }) => {
      seen.push(e.target.value!.getUint8(0));
    };
    char.addEventListener('characteristicvaluechanged', listener);
    expect(await char.startNotifications()).toBe(char);
    await char.startNotifications(); // doublon sans effet
    expect(client.startNotifications).toHaveBeenCalledTimes(1);
    expect(client.startNotifications.mock.calls[0]!.slice(0, 3))
      .toEqual([DEVICE_ID, SERVICE_COMMAND, CHAR_COMMAND]);

    notifyCallback()(new DataView(new Uint8Array([0x42]).buffer));
    expect(seen).toEqual([0x42]);
    expect(char.value?.getUint8(0)).toBe(0x42);

    char.removeEventListener('characteristicvaluechanged', listener);
    notifyCallback()(new DataView(new Uint8Array([0x43]).buffer));
    expect(seen).toEqual([0x42]);
  });

  it('stopNotifications : seulement si démarré, redémarrage possible ensuite', async () => {
    const { char } = await connectedChar();
    await char.stopNotifications!();
    expect(client.stopNotifications).not.toHaveBeenCalled();

    await char.startNotifications();
    await char.stopNotifications!();
    await char.stopNotifications!(); // idempotent
    expect(client.stopNotifications).toHaveBeenCalledTimes(1);
    expect(client.stopNotifications).toHaveBeenCalledWith(DEVICE_ID, SERVICE_COMMAND, CHAR_COMMAND);

    await char.startNotifications();
    expect(client.startNotifications).toHaveBeenCalledTimes(2);
  });

  it('échec de startNotifications : propagé et réessayable', async () => {
    const { char } = await connectedChar();
    client.startNotifications.mockRejectedValueOnce(new Error('CCCD refusé'));
    await expect(char.startNotifications()).rejects.toThrow('CCCD refusé');
    await char.startNotifications();
    expect(client.startNotifications).toHaveBeenCalledTimes(2);
  });

  it('readValue : valeur renvoyée et mémorisée, erreur propagée sans écraser', async () => {
    const { char } = await connectedChar();
    const value = await char.readValue!();
    expect(client.read).toHaveBeenCalledWith(DEVICE_ID, SERVICE_COMMAND, CHAR_COMMAND);
    expect([...new Uint8Array(value.buffer)]).toEqual([0xa5, 0xb6]);
    expect(char.value).toBe(value);

    client.read.mockRejectedValueOnce(new Error('lecture impossible'));
    await expect(char.readValue!()).rejects.toThrow('lecture impossible');
    expect(char.value).toBe(value);
  });

  it('écritures : avec/sans réponse, writeValue = avec réponse, conversion DataView', async () => {
    const { char } = await connectedChar();
    // Vue décalée dans un buffer plus grand : l'offset doit être respecté.
    const backing = new Uint8Array([0x00, 0xa5, 0xb6, 0x01, 0xff]);
    await char.writeValueWithResponse!(backing.subarray(1, 4));
    let sent = client.write.mock.calls[0]![3] as DataView;
    expect(client.write.mock.calls[0]!.slice(0, 3))
      .toEqual([DEVICE_ID, SERVICE_COMMAND, CHAR_COMMAND]);
    expect([...new Uint8Array(sent.buffer, sent.byteOffset, sent.byteLength)])
      .toEqual([0xa5, 0xb6, 0x01]);

    await char.writeValueWithoutResponse!(new Uint8Array([0x10, 0x20]).buffer);
    expect(client.writeWithoutResponse).toHaveBeenCalledTimes(1);
    sent = client.writeWithoutResponse.mock.calls[0]![3] as DataView;
    expect([...new Uint8Array(sent.buffer, sent.byteOffset, sent.byteLength)])
      .toEqual([0x10, 0x20]);

    const view = new DataView(new Uint8Array([0x30]).buffer);
    await char.writeValue!(view);
    expect(client.write).toHaveBeenCalledTimes(2);
    expect(client.write.mock.calls[1]![3]).toBe(view); // DataView transmis tel quel
  });

  it('échec d\'écriture : erreur propagée', async () => {
    const { char } = await connectedChar();
    client.write.mockRejectedValueOnce(new Error('GATT busy'));
    await expect(char.writeValueWithResponse!(new Uint8Array([1])))
      .rejects.toThrow('GATT busy');
    client.writeWithoutResponse.mockRejectedValueOnce(new Error('GATT busy'));
    await expect(char.writeValueWithoutResponse!(new Uint8Array([1])))
      .rejects.toThrow('GATT busy');
  });
});

describe('nativeLocks', () => {
  it('verrou toujours accordé, résultat et erreurs du callback transmis', async () => {
    const result = await nativeLocks.request('vmi-ble', { ifAvailable: true }, async (lock) => {
      expect(lock).not.toBeNull();
      return 42;
    });
    expect(result).toBe(42);
    await expect(nativeLocks.request('vmi-ble', { ifAvailable: true }, async () => {
      throw new Error('session en échec');
    })).rejects.toThrow('session en échec');
  });
});
