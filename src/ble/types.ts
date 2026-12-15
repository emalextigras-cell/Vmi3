import type { RoomNotification, StateNotification } from '../protocol/vmi';
import type { HistoryStore } from '../domain/history';
import type { ClockJournalEntry } from '../domain/clock-journal';
import type { RejectedLiveValue, ResolvedProbe } from '../domain/live';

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
export interface BleValueEvent { target: BleCharacteristic & { value?: DataView | undefined } }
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
  /** MTU négocié si la plateforme l'expose (natif) : diagnostic corruption. */
  getMtu?(): Promise<number>;
  getPrimaryServices?(): Promise<BleService[]>;
}
export interface BleDevice {
  id: string;
  name?: string | undefined;
  gatt?: BleServer;
  addEventListener(type: 'gattserverdisconnected', listener: () => void): void;
  removeEventListener(type: 'gattserverdisconnected', listener: () => void): void;
}
export interface BluetoothLike {
  /** true si pile BLE native (app Android) : pas de contournement Chrome. */
  native?: boolean;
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
  /**
   * Salon/sondes après filtre anti-saut (domain/live) : les températures et
   * humidités sont les dernières valeurs acceptées, pas forcément celles de
   * la dernière trame brute (voir `rejected`).
   */
  room?: RoomNotification;
  /** Sondes résolues par localisation (0/1, 0x08 = vide) après filtre
   * anti-saut ; reading null = aucune mesure publiable, jamais inventée. */
  probes?: { first: ResolvedProbe; second: ResolvedProbe };
  /** Dernière trame live valide, tous flux confondus. */
  updatedAt?: number;
  /** Dernière trame reçue de chaque flux (fraîcheur par flux, même si une
   * valeur de la trame a été écartée par le filtre : le flux est vivant). */
  stateAt?: number;
  roomAt?: number;
  probesAt?: number;
  /** Valeurs brutes actuellement écartées par le filtre anti-saut (une par
   * champ concerné, effacée dès que le champ accepte une valeur). */
  rejected?: RejectedLiveValue[];
}

export interface DiagnosticEntry {
  at: number;
  step: string;
  message: string;
  durationMs?: number;
  errorName?: string;
}

export type HistoryStatus = 'idle' | 'downloading' | 'done' | 'cancelled' | 'error';

export interface HistorySnapshot {
  status: HistoryStatus;
  /** Lignes annoncées par la VMI (registre 0x20), null si inconnu. */
  announced: number | null;
  /** Lignes datées reçues pendant ce transfert. */
  receivedRows: number;
  /** Nouvelles lignes ajoutées au stockage local. */
  newRows: number;
  fragments: number;
  gaps: number;
  invalidFrames: number;
  message: string | null;
  /** Historique stocké localement (dédupliqué), pour liste et export. */
  store: HistoryStore;
  /** Chargement/migration IndexedDB : 'loading' au démarrage seulement. */
  storageState: 'loading' | 'ready' | 'error';
  /** Échec de stockage à afficher (migration, sauvegarde, effacement). */
  storageError: string | null;
  /** Journal persistant du décalage d'horloge historique (voir clock-journal). */
  clockJournal: ClockJournalEntry[];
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
  /** Mise à l'heure envoyée à la connexion (comme VMI+) : ack reçu ou non. */
  clockSynced: boolean | null;
  /**
   * Instant où le premier polling borné de cette session et la mise à
   * l'heure sont terminés. L'historique automatique attend ce signal :
   * sinon il démarre dès le statut « connecté », suspend le premier
   * polling, puis son flood résiduel laisse l'écran sans aucune mesure
   * (cas réel build 136, flux figés > 60 s). Null avant ce point et
   * après déconnexion.
   */
  autoHistoryReadyAt: number | null;
  /** Screen Wake Lock actuellement tenu (écran maintenu allumé). */
  wakeLockHeld: boolean;
  /** Screen Wake Lock supporté par ce navigateur. */
  wakeLockSupported: boolean;
  history: HistorySnapshot;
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
