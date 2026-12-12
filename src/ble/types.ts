import type { ProbesNotification, RoomNotification, StateNotification } from '../protocol/vmi';

/** Sous-ensemble Web Bluetooth utilisé — injectable pour les tests. */
export interface BleDescriptor {
  uuid?: string;
  readValue(): Promise<DataView>;
}
export interface BleCharacteristic {
  uuid?: string | undefined;
  properties?: {
    notify?: boolean; indicate?: boolean; read?: boolean;
    write?: boolean; writeWithoutResponse?: boolean;
  };
  startNotifications(): Promise<BleCharacteristic>;
  stopNotifications?(): Promise<BleCharacteristic>;
  readValue?(): Promise<DataView>;
  getDescriptor?(uuid: string | number): Promise<BleDescriptor>;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
  writeValue?(value: BufferSource): Promise<void>;
  addEventListener(type: 'characteristicvaluechanged', listener: (e: BleValueEvent) => void): void;
  removeEventListener(type: 'characteristicvaluechanged', listener: (e: BleValueEvent) => void): void;
}
export interface BleValueEvent { target: BleCharacteristic & { value?: DataView } }
export interface BleService {
  uuid?: string;
  getCharacteristic(uuid: string): Promise<BleCharacteristic>;
  getCharacteristics?(): Promise<BleCharacteristic[]>;
}
export interface BleServer {
  connected: boolean;
  connect(): Promise<BleServer>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<BleService>;
  getPrimaryServices?(): Promise<BleService[]>;
}
export interface BleDevice {
  id: string;
  name?: string;
  gatt?: BleServer;
  addEventListener(type: 'gattserverdisconnected', listener: () => void): void;
  removeEventListener(type: 'gattserverdisconnected', listener: () => void): void;
}
export interface BluetoothLike {
  requestDevice(options: { filters: { services?: string[]; namePrefix?: string }[]; optionalServices: string[] }): Promise<BleDevice>;
}
export interface LockManagerLike {
  request<T>(name: string, options: { ifAvailable: true }, callback: (lock: object | null) => Promise<T>): Promise<T>;
}

export type SessionStatus =
  | 'idle' | 'acquiring-lock' | 'selecting' | 'connecting' | 'discovering'
  | 'enabling-notifications' | 'retrying' | 'connected' | 'degraded' | 'disconnecting' | 'error';

export interface LiveData {
  state?: StateNotification;
  room?: RoomNotification;
  probes?: ProbesNotification;
  updatedAt?: number;
}

export interface DiagnosticEntry {
  at: number;
  step: string;
  message: string;
  durationMs?: number;
  errorName?: string;
}

export interface SessionSnapshot {
  status: SessionStatus;
  deviceName: string | null;
  degradedReasons: string[];
  lastError: string | null;
  data: LiveData;
  diagnostic: DiagnosticEntry[];
  connectedAt: number | null;
  statusDetail: string | null;
  /** Appareil déjà sélectionné, réutilisable sans rouvrir le sélecteur. */
  hasKnownDevice: boolean;
}

export const STATUS_LABELS: Record<SessionStatus, string> = {
  idle: 'Déconnecté',
  'acquiring-lock': 'Vérification des autres onglets…',
  selecting: 'Choix de la VMI…',
  connecting: 'Connexion GATT…',
  discovering: 'Découverte des services…',
  'enabling-notifications': 'Activation des notifications…',
  retrying: 'Nouvelle tentative de connexion…',
  connected: 'Connecté',
  degraded: 'Connecté (mode dégradé)',
  disconnecting: 'Déconnexion…',
  error: 'Erreur — reconnexion manuelle requise',
};
