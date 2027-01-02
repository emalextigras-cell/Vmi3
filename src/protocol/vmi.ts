/**
 * Protocole Bluetooth VMI (Purevent) — constantes et décodage validés dans Vmi2.
 * Aucune dépendance navigateur ni React : fonctions pures, testables.
 */
export const SERVICE_COMMAND = '0003cbbb-0000-1000-8000-00805f9b0131';
export const CHAR_COMMAND = '0003cbb1-0000-1000-8000-00805f9b0131';
export const SERVICE_TELEMETRY = '0003cab5-0000-1000-8000-00805f9b0131';
export const CHAR_TELEMETRY = '0003caa2-0000-1000-8000-00805f9b0131';

/** Registres de lecture utilisés par le polling Vmi2 (valeur 0). */
export const POLL_REGISTERS = [
  { register: 3, kind: 'state' },
  { register: 6, kind: 'room' },
  { register: 7, kind: 'probes' },
] as const;

export function crc(data: Iterable<number>): number {
  let c = 0;
  for (const b of data) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 1) & 255 : (c << 1) & 255;
  }
  return c ^ 0x13;
}

function assertByte(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new RangeError(`${name} doit être un entier compris entre 0 et 255.`);
  }
}

/** Seules écritures autorisées : lectures 3/6/7 et historique, valeur 0. */
export const COMMAND_REGISTER_ALLOWLIST = [3, 6, 7, 0x20, 0x22, 0x2c] as const;

export function commandFrame(register: number, value: number): Uint8Array<ArrayBuffer> {
  assertByte('register', register);
  assertByte('value', value);
  if (!(COMMAND_REGISTER_ALLOWLIST as readonly number[]).includes(register) || value !== 0) {
    throw new RangeError('écriture Bluetooth hors liste autorisée (lecture/historique, valeur 0)');
  }
  const d = [0xa5, 0xb6, 0x10, 0x06, 0x05, register, 0, 0, 0, value];
  return new Uint8Array([...d, crc(d)]);
}

export function timeFrame(d: Date): Uint8Array<ArrayBuffer> {
  const b = [0xa5, 0xb6, 0x1a, 0x06, 0x06, d.getFullYear() % 100, d.getMonth() + 1,
    d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
  return new Uint8Array([...b, crc(b)]);
}

export const toHex = (a: ArrayLike<number>): string =>
  Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * `length` = longueur déclarée de la trame pour une notification reconnue
 * et valide ; longueur réelle de la notification pour `invalid`/`unknown`.
 * Les notifications réelles peuvent être paddées au-delà de la trame
 * déclarée (capture : 182 octets pour une trame historique de 116).
 */
export type VmiNotification =
  | { kind: 'invalid'; type: number; length: number; reason: 'truncated' | 'length' | 'checksum' }
  | { kind: 'history'; valid: true; length: number; sequence: number; chunkIndex: number; blockType: number; payload: Uint8Array }
  | { kind: 'history'; valid: false; length: number; reason: 'truncated' | 'length' | 'checksum' | 'payload' }
  | { kind: 'history-prepare'; length: number }
  | { kind: 'history-count'; count: number; length: number }
  | { kind: 'ack'; length: number }
  | {
      kind: 'state'; filter: number; days: number; volume: number;
      rawSpeed: number; boost: boolean; holiday: boolean;
      surventilation: boolean; preheatSetpoint: number; summerLimit: number;
      fixedAirflow: boolean; renewal: number; airChangesPerHour: number;
      airflowM3h: number; preheatOn: boolean; rawFrame: number[];
    }
  | { kind: 'room'; temperature: number; humidity: number }
  | {
      kind: 'probes'; firstLocation: number; firstTemperature: number; firstHumidity: number;
      secondLocation: number; secondTemperature: number; secondHumidity: number;
    }
  | {
      kind: 'unknown'; type: number; length: number;
      reason: 'type' | 'room-discriminant' | 'history-count-discriminant';
    };

export type StateNotification = Extract<VmiNotification, { kind: 'state' }>;
export type RoomNotification = Extract<VmiNotification, { kind: 'room' }>;
export type ProbesNotification = Extract<VmiNotification, { kind: 'probes' }>;

function hasValidChecksum(bytes: Uint8Array, frameLength: number): boolean {
  let checksum = 0;
  for (let i = 2; i < frameLength - 2; i++) checksum ^= bytes[i] ?? 0;
  return checksum === bytes[frameLength - 1];
}

/**
 * Décodage pur des notifications VMI observées (port typé du décodeur Vmi2).
 * Températures live (salon/sondes) en octets signés complément à deux :
 * convention Purevent (`octet - 256` au-delà de 127), référence prioritaire
 * pour le modèle d'Alexis (vérifiée sur logiciel 6.4.002). Le décodeur
 * générique Urban utilise `octet - 255` : divergence connue d'1 °C sous
 * zéro, non tranchée par une capture réelle — mais dans les deux cas un
 * octet 253 vaut environ -3 °C, pas 253 °C rejeté hors plage par le
 * filtre live, qui figeait l'affichage sur l'ancienne valeur en cas de
 * gel (audit 13/12/2026, point 4). Les octets de réglage de la trame
 * état (consignes, limite estivale) restent non signés.
 */
export function decodeNotification(input: Uint8Array | ArrayBuffer | number[]): VmiNotification | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input as ArrayBuffer);
  if (bytes.length < 3 || bytes[0] !== 0xa5 || bytes[1] !== 0xb6) return null;
  const type = bytes[2] ?? 0;
  const requiredLengths: Record<number, number> = { 0x01: 61, 0x02: 15, 0x03: 15, 0x04: 11, 0x23: 6, 0x30: 116, 0x50: 21 };
  const requiredLength = requiredLengths[type];
  if (!requiredLength) return { kind: 'unknown', type, length: bytes.length, reason: 'type' };
  const invalid = (reason: 'truncated' | 'length' | 'checksum'): VmiNotification =>
    type === 0x30
      ? { kind: 'history', valid: false, length: bytes.length, reason }
      : { kind: 'invalid', type, length: bytes.length, reason };

  if (bytes.length < 5) return invalid('truncated');
  const frameLength = (bytes[4] ?? 0) + 6;
  if (frameLength < requiredLength) return invalid('length');
  if (bytes.length < frameLength) return invalid('truncated');
  if (!hasValidChecksum(bytes, frameLength)) return invalid('checksum');

  const u16 = (i: number): number => (bytes[i] ?? 0) | ((bytes[i + 1] ?? 0) << 8);
  const u8 = (i: number): number => bytes[i] ?? 0;
  /** Température live signée int8 (degrés entiers, voir en-tête du décodeur). */
  const i8 = (i: number): number => { const v = u8(i); return v > 127 ? v - 256 : v; };

  if (type === 0x30) {
    // Capture VMI+ : séquence u16 octets 9-10, bloc octet 11, fragment
    // octet 12 (pas de 10), texte CSV latin-1 dès l'octet 14.
    let end = 14;
    while (end < frameLength - 1 && bytes[end] !== 0) end++;
    // Aucun fragment vide dans la capture : l'accepter ferait avancer
    // l'assembleur et pourrait certifier une ligne incomplète. En
    // revanche, un texte sans zéro reste accepté : la longueur maximale
    // réelle du firmware n'est pas prouvée au-delà des 85 caractères
    // observés, donc on ne refuse pas un éventuel fragment plus long.
    if (end === 14) {
      return { kind: 'history', valid: false, length: bytes.length, reason: 'payload' };
    }
    return {
      kind: 'history', valid: true, length: frameLength,
      sequence: u16(9), chunkIndex: u8(12), blockType: u8(11),
      payload: bytes.slice(14, end),
    };
  }
  if (type === 0x50) return { kind: 'history-prepare', length: frameLength };
  if (type === 0x01) {
    const volume = u16(22);
    const renewal = u16(47);
    return {
      kind: 'state',
      rawFrame: Array.from(bytes.slice(0, frameLength)),
      filter: u16(28), days: u16(26), volume,
      rawSpeed: u8(34),
      boost: u8(44) === 1, holiday: u8(43) > 0, // octet 43 : vacances oui/non (source externe, à confirmer Purevent au retour)
      surventilation: u8(33) === 0, // Purevent 6.4.002 : 0 = surventilation active
      preheatSetpoint: u8(35), summerLimit: u8(38),
      fixedAirflow: u8(45) === 1, renewal,
      airChangesPerHour: renewal / 1000,
      airflowM3h: Math.round((renewal * volume) / 1000),
      preheatOn: u8(53) === 1,
    };
  }
  if (type === 0x02) {
    if (u8(10) !== 0x03) {
      return { kind: 'unknown', type, length: bytes.length, reason: 'room-discriminant' };
    }
    return { kind: 'room', temperature: i8(11), humidity: u8(13) };
  }
  if (type === 0x03) {
    return {
      kind: 'probes',
      firstLocation: u8(5), firstTemperature: i8(6), firstHumidity: u8(8),
      secondLocation: u8(10), secondTemperature: i8(11), secondHumidity: u8(13),
    };
  }
  if (type === 0x04 && u8(5) === 0x02) return { kind: 'history-count', count: u16(6), length: frameLength };
  if (type === 0x23) return { kind: 'ack', length: frameLength };
  return {
    kind: 'unknown', type, length: bytes.length,
    reason: type === 0x04 ? 'history-count-discriminant' : 'type',
  };
}
