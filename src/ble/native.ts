import { BleClient } from '@capacitor-community/bluetooth-le';
import type {
  BleCharacteristic, BleDevice, BleServer, BleService, BleValueEvent,
  BluetoothLike, LockManagerLike,
} from './types';
import { SERVICE_COMMAND, SERVICE_TELEMETRY } from '../protocol/vmi';

/**
 * Adaptateur BLE natif (Capacitor, Android) : implémente les interfaces
 * Web Bluetooth de types.ts par-dessus @capacitor-community/bluetooth-le,
 * pour que VmiBleSession fonctionne sans changement de logique.
 *
 * Raison d'être (2026-12-13) : la pile Bluetooth d'Android/Chrome coince
 * après une session Web Bluetooth (toute opération caractéristique pend,
 * seul un redémarrage du téléphone purge l'état), alors que les apps
 * natives (VMI+) passent par la pile native sans ce blocage.
 */

type Listener = (e: BleValueEvent) => void;

class NativeCharacteristic implements BleCharacteristic {
  readonly uuid: string;
  readonly properties: NonNullable<BleCharacteristic['properties']>;
  value: DataView | undefined;
  private readonly listeners = new Set<Listener>();
  private notificationsStarted = false;

  constructor(
    private readonly deviceId: string,
    private readonly serviceUuid: string,
    uuid: string,
    properties: NonNullable<BleCharacteristic['properties']>,
  ) {
    this.uuid = uuid;
    this.properties = properties;
  }

  addEventListener(_type: 'characteristicvaluechanged', listener: Listener): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'characteristicvaluechanged', listener: Listener): void {
    this.listeners.delete(listener);
  }

  private emit(value: DataView): void {
    this.value = value;
    const event: BleValueEvent = { target: this };
    for (const listener of [...this.listeners]) listener(event);
  }

  async startNotifications(): Promise<BleCharacteristic> {
    if (!this.notificationsStarted) {
      await BleClient.startNotifications(this.deviceId, this.serviceUuid, this.uuid, (value) => {
        this.emit(value);
      });
      this.notificationsStarted = true;
    }
    return this;
  }

  async stopNotifications(): Promise<BleCharacteristic> {
    if (this.notificationsStarted) {
      this.notificationsStarted = false;
      await BleClient.stopNotifications(this.deviceId, this.serviceUuid, this.uuid);
    }
    return this;
  }

  async readValue(): Promise<DataView> {
    const value = await BleClient.read(this.deviceId, this.serviceUuid, this.uuid);
    this.value = value;
    return value;
  }

  private static toDataView(value: BufferSource): DataView {
    if (value instanceof DataView) return value;
    if (ArrayBuffer.isView(value)) {
      return new DataView(value.buffer, value.byteOffset, value.byteLength);
    }
    return new DataView(value);
  }

  async writeValueWithResponse(value: BufferSource): Promise<void> {
    await BleClient.write(
      this.deviceId, this.serviceUuid, this.uuid, NativeCharacteristic.toDataView(value),
    );
  }

  async writeValueWithoutResponse(value: BufferSource): Promise<void> {
    await BleClient.writeWithoutResponse(
      this.deviceId, this.serviceUuid, this.uuid, NativeCharacteristic.toDataView(value),
    );
  }

  async writeValue(value: BufferSource): Promise<void> {
    await this.writeValueWithResponse(value);
  }
}

class NativeService implements BleService {
  readonly uuid: string;
  private readonly characteristics: NativeCharacteristic[];

  constructor(deviceId: string, uuid: string, chars: { uuid: string; properties: NonNullable<BleCharacteristic['properties']> }[]) {
    this.uuid = uuid;
    this.characteristics = chars.map(
      (c) => new NativeCharacteristic(deviceId, uuid, c.uuid, c.properties),
    );
  }

  async getCharacteristic(uuid: string): Promise<BleCharacteristic> {
    const found = this.characteristics.find((c) => c.uuid.toLowerCase() === uuid.toLowerCase());
    if (!found) {
      throw Object.assign(new Error(`Caractéristique ${uuid} introuvable.`), { name: 'NotFoundError' });
    }
    return found;
  }

  async getCharacteristics(): Promise<BleCharacteristic[]> {
    return [...this.characteristics];
  }
}

class NativeServer implements BleServer {
  connected = false;
  private services: NativeService[] | null = null;
  private generation = 0;
  private pendingDisconnect: Promise<void> = Promise.resolve();

  constructor(
    private readonly deviceId: string,
    private readonly onDisconnected: () => void,
  ) {}

  async connect(): Promise<BleServer> {
    const gen = ++this.generation;
    await this.pendingDisconnect;
    await BleClient.connect(this.deviceId, () => {
      if (gen === this.generation && this.connected) {
        this.connected = false;
        this.services = null;
        this.onDisconnected();
      }
    });
    if (gen !== this.generation) {
      // Connect périmé (timeout/abandon) : ne pas laisser de liaison fantôme.
      await BleClient.disconnect(this.deviceId).catch(() => { /* déjà fermé */ });
      throw Object.assign(new Error('Connexion native abandonnée.'), { name: 'AbortError' });
    }
    this.connected = true;
    this.services = null;
    return this;
  }

  async getMtu(): Promise<number> {
    return BleClient.getMtu(this.deviceId);
  }

  disconnect(): void {
    const wasConnected = this.connected;
    this.generation++;
    this.connected = false;
    this.services = null;
    this.pendingDisconnect = BleClient.disconnect(this.deviceId).catch(() => { /* déjà fermé */ });
    if (wasConnected) this.onDisconnected();
  }

  private async loadServices(): Promise<NativeService[]> {
    if (!this.services) {
      // getServices() ne fait que lire le cache GATT d'Android, qui peut
      // être vide juste après connect() (cas réel 2026-12-13 : service
      // commande « introuvable » aux tentatives 1-2, découverte OK après
      // 15 s de stabilisation). discoverServices() rafraîchit le cache et
      // attend la fin de la découverte avant de lire les services.
      await BleClient.discoverServices(this.deviceId);
      let raw = await BleClient.getServices(this.deviceId);
      if (raw.length === 0) {
        await BleClient.discoverServices(this.deviceId);
        raw = await BleClient.getServices(this.deviceId);
      }
      this.services = raw.map((s) => new NativeService(
        this.deviceId,
        s.uuid,
        s.characteristics.map((c) => ({
          uuid: c.uuid,
          properties: {
            notify: c.properties.notify,
            indicate: c.properties.indicate,
            read: c.properties.read,
            write: c.properties.write,
            writeWithoutResponse: c.properties.writeWithoutResponse,
          },
        })),
      ));
    }
    return this.services;
  }

  async getPrimaryService(uuid: string): Promise<BleService> {
    const services = await this.loadServices();
    const found = services.find((s) => s.uuid.toLowerCase() === uuid.toLowerCase());
    if (!found) {
      throw Object.assign(new Error(`Service ${uuid} introuvable.`), { name: 'NotFoundError' });
    }
    return found;
  }

  async getPrimaryServices(): Promise<BleService[]> {
    return this.loadServices();
  }
}

class NativeDevice implements BleDevice {
  readonly id: string;
  readonly name: string | undefined;
  readonly gatt: BleServer;
  private readonly disconnectListeners = new Set<() => void>();

  constructor(deviceId: string, name: string | undefined) {
    this.id = deviceId;
    this.name = name;
    this.gatt = new NativeServer(deviceId, () => {
      for (const listener of [...this.disconnectListeners]) listener();
    });
  }

  addEventListener(_type: 'gattserverdisconnected', listener: () => void): void {
    this.disconnectListeners.add(listener);
  }

  removeEventListener(_type: 'gattserverdisconnected', listener: () => void): void {
    this.disconnectListeners.delete(listener);
  }
}

/** BluetoothLike natif : sélection via le dialogue du plugin (scan Android). */
export class NativeBluetooth implements BluetoothLike {
  readonly native = true;
  private initialized = false;

  async requestDevice(options: {
    filters: { services?: string[]; namePrefix?: string }[];
    optionalServices: string[];
  }): Promise<BleDevice> {
    if (!this.initialized) {
      await BleClient.initialize({ androidNeverForLocation: true });
      this.initialized = true;
    }
    if (!(await BleClient.isEnabled())) {
      await BleClient.requestEnable();
    }
    const services = options.filters.flatMap((f) => f.services ?? []);
    const device = await BleClient.requestDevice({
      services: services.length > 0 ? services : [SERVICE_COMMAND],
      optionalServices: options.optionalServices.length > 0
        ? options.optionalServices
        : [SERVICE_COMMAND, SERVICE_TELEMETRY],
    });
    return new NativeDevice(device.deviceId, device.name);
  }
}

/**
 * Verrou toujours accordé : en natif, une seule instance de l'application
 * existe, pas de conflit inter-onglets à arbitrer.
 */
export const nativeLocks: LockManagerLike = {
  async request<T>(
    _name: string,
    _options: { ifAvailable: true },
    callback: (lock: object | null) => Promise<T>,
  ): Promise<T> {
    return callback({});
  },
};
