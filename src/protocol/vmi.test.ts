import { describe, expect, it } from 'vitest';
import { commandFrame, crc, decodeNotification, timeFrame, toHex } from './vmi';

/** Construit une trame de notification valide (checksum XOR façon Purevent). */
function notification(type: number, payload: number[]): Uint8Array {
  const frameLength = payload.length + 6;
  const bytes = new Uint8Array(frameLength);
  bytes[0] = 0xa5; bytes[1] = 0xb6; bytes[2] = type; bytes[4] = frameLength - 6;
  bytes.set(payload, 5);
  let checksum = 0;
  for (let i = 2; i < frameLength - 2; i++) checksum ^= bytes[i] ?? 0;
  bytes[frameLength - 1] = checksum;
  return bytes;
}

describe('protocole VMI', () => {
  it('CRC et trame commande conformes à Vmi2', () => {
    expect(toHex(commandFrame(3, 0))).toBe(`a5b61006050300000000${crc([0xa5, 0xb6, 0x10, 0x06, 0x05, 3, 0, 0, 0, 0]).toString(16).padStart(2, '0')}`);
    expect(commandFrame(3, 0)).toHaveLength(11);
    expect(() => commandFrame(256, 0)).toThrow(RangeError);
    // Liste autorisée : registres de lecture/historique seulement, valeur 0.
    for (const r of [3, 6, 7, 0x20, 0x22, 0x2c]) expect(commandFrame(r, 0)).toHaveLength(11);
    expect(() => commandFrame(4, 0)).toThrow(RangeError);
    expect(() => commandFrame(3, 1)).toThrow(RangeError);
  });

  it('trame horloge', () => {
    const f = timeFrame(new Date(2026, 11, 12, 18, 30, 5));
    expect(Array.from(f.slice(0, 11))).toEqual([0xa5, 0xb6, 0x1a, 0x06, 0x06, 26, 12, 12, 18, 30, 5]);
  });

  it('décode une trame état 0x01', () => {
    const payload = new Array<number>(55).fill(0);
    payload[17] = 0x64; payload[18] = 0x00; // volume octet 22 = 100
    payload[21] = 0x2c; payload[22] = 0x01; // jours octet 26 = 300
    payload[23] = 0x32; payload[24] = 0x00; // filtre octet 28 = 50
    payload[28] = 1; // octet 33 : surventilation inactive
    payload[29] = 2; // rawSpeed octet 34
    payload[42] = 0; // octet 47 renewal bas
    payload[43] = 2; // renewal = 512 -> 0.512 vol/h, 51 m3/h
    const decoded = decodeNotification(notification(0x01, payload));
    expect(decoded?.kind).toBe('state');
    if (decoded?.kind === 'state') {
      expect(decoded.volume).toBe(100);
      expect(decoded.days).toBe(300);
      expect(decoded.filter).toBe(50);
      expect(decoded.rawSpeed).toBe(2);
      expect(decoded.surventilation).toBe(false);
      expect(decoded.airChangesPerHour).toBeCloseTo(0.512);
      expect(decoded.airflowM3h).toBe(51);
    }
  });

  it('octet 43 vacances oui/non et octet 38 limite été unique', () => {
    const payload = new Array<number>(55).fill(0);
    payload[33] = 25; // octet 38 : limite été
    payload[38] = 1; // octet 43 : vacances actif, pas un nombre de jours
    const decoded = decodeNotification(notification(0x01, payload));
    expect(decoded?.kind).toBe('state');
    if (decoded?.kind === 'state') {
      expect(decoded.holiday).toBe(true);
      expect(decoded.summerLimit).toBe(25);
      expect(decoded).not.toHaveProperty('vacationDays');
      expect(decoded).not.toHaveProperty('maxTemperature');
      expect(decoded.rawFrame[43]).toBe(1);
      expect(decoded.rawFrame[38]).toBe(25);
    }
    payload[38] = 0;
    const off = decodeNotification(notification(0x01, payload));
    if (off?.kind === 'state') expect(off.holiday).toBe(false);
  });

  it('décode pièce 0x02 et sondes 0x03', () => {
    const room = new Array<number>(10).fill(0);
    room[5] = 0x03; room[6] = 21; room[8] = 45; // octets 10, 11, 13
    expect(decodeNotification(notification(0x02, room))).toEqual({ kind: 'room', temperature: 21, humidity: 45 });
    const probes = new Array<number>(10).fill(0);
    probes[0] = 1; probes[1] = 20; probes[3] = 40; probes[5] = 2; probes[6] = 19; probes[8] = 55;
    expect(decodeNotification(notification(0x03, probes))).toEqual({
      kind: 'probes', firstLocation: 1, firstTemperature: 20, firstHumidity: 40,
      secondLocation: 2, secondTemperature: 19, secondHumidity: 55,
    });
  });

  it('températures négatives : octets signés complément à deux (gel, audit point 4)', () => {
    // Référence Purevent (modèle d'Alexis) : octet - 256 au-delà de 127.
    // -3 °C extérieur = octet 253, pas 253 °C rejeté hors plage.
    const probes = new Array<number>(10).fill(0);
    probes[0] = 1; probes[1] = 253; probes[3] = 40; // sonde 1 : -3 °C
    probes[5] = 2; probes[6] = 248; probes[8] = 55; // sonde 2 : -8 °C
    expect(decodeNotification(notification(0x03, probes))).toEqual({
      kind: 'probes', firstLocation: 1, firstTemperature: -3, firstHumidity: 40,
      secondLocation: 2, secondTemperature: -8, secondHumidity: 55,
    });
    const room = new Array<number>(10).fill(0);
    room[5] = 0x03; room[6] = 255; room[8] = 45; // salon : -1 °C
    expect(decodeNotification(notification(0x02, room)))
      .toEqual({ kind: 'room', temperature: -1, humidity: 45 });
    // Bornes int8 : 0 et 127 inchangés, 128 = -128 (le filtre live rejettera).
    const edge = new Array<number>(10).fill(0);
    edge[5] = 0x03; edge[6] = 127; edge[8] = 45;
    expect(decodeNotification(notification(0x02, edge)))
      .toMatchObject({ kind: 'room', temperature: 127 });
    edge[6] = 128;
    expect(decodeNotification(notification(0x02, edge)))
      .toMatchObject({ kind: 'room', temperature: -128 });
    edge[6] = 0;
    expect(decodeNotification(notification(0x02, edge)))
      .toMatchObject({ kind: 'room', temperature: 0 });
  });

  it('caractérisation : padding après la trame déclarée accepté, length = trame déclarée', () => {
    // Capture réelle : notification de 182 octets, trame utile plus
    // courte, padding zéro ensuite. Refuser l'excédent casserait le réel.
    const frame = notification(0x01, new Array<number>(55).fill(0));
    const padded = new Uint8Array(182);
    padded.set(frame);
    const decoded = decodeNotification(padded);
    expect(decoded?.kind).toBe('state');
    if (decoded?.kind === 'state') {
      expect(decoded.rawFrame).toHaveLength(61);
    }
    // Même excédent non nul : accepté aujourd'hui, règle firmware
    // indéterminée — caractérisé, pas promu en garantie.
    const nonzero = new Uint8Array(62);
    nonzero.set(frame);
    nonzero[61] = 0xff;
    expect(decodeNotification(nonzero)?.kind).toBe('state');
    // Voisin sain sans padding : même décodage.
    expect(decodeNotification(frame)?.kind).toBe('state');
  });

  it('caractérisation : longueur déclarée supérieure au minimum acceptée', () => {
    const longerState = notification(0x01, new Array<number>(56).fill(0));
    expect(longerState).toHaveLength(62);
    expect(decodeNotification(longerState)?.kind).toBe('state');
    // Historique déclaré 117 au lieu des 116 observés : accepté aussi.
    const payload = new Array<number>(111).fill(0);
    payload[4] = 7; // séquence octet 9
    payload[9] = 'x'.charCodeAt(0); // texte octet 14
    const history = notification(0x30, payload);
    expect(history).toHaveLength(117);
    expect(decodeNotification(history)).toMatchObject({
      kind: 'history', valid: true, length: 117, sequence: 7,
    });
  });

  it('caractérisation : octet juste avant le checksum hors somme', () => {
    // hasValidChecksum exclut frameLength-2 ; sa règle firmware est
    // indéterminée (zéro de padding dans la capture), donc aucun
    // durcissement : le muter ne change pas le verdict.
    const frame = notification(0x01, new Array<number>(55).fill(0));
    frame[59] = 0xff;
    expect(decodeNotification(frame)?.kind).toBe('state');
    const bad = notification(0x01, new Array<number>(55).fill(0));
    bad[58] = 0xff; // octet couvert par la somme : rejeté
    expect(decodeNotification(bad)).toMatchObject({ kind: 'invalid', reason: 'checksum' });
  });

  it('caractérisation : prédicats booléens asymétriques, holiday > 0 contre === 1', () => {
    const payload = new Array<number>(55).fill(0);
    payload[38] = 2; // octet 43 holiday
    payload[39] = 2; // octet 44 boost
    payload[40] = 2; // octet 45 fixedAirflow
    payload[48] = 2; // octet 53 preheatOn
    const decoded = decodeNotification(notification(0x01, payload));
    expect(decoded?.kind).toBe('state');
    if (decoded?.kind === 'state') {
      // Indéterminé firmware : caractérisé tel quel, pas harmonisé.
      expect(decoded.holiday).toBe(true);
      expect(decoded.boost).toBe(false);
      expect(decoded.fixedAirflow).toBe(false);
      expect(decoded.preheatOn).toBe(false);
    }
    payload[38] = 1; payload[39] = 1; payload[40] = 1; payload[48] = 1;
    const ones = decodeNotification(notification(0x01, payload));
    if (ones?.kind === 'state') {
      expect([ones.holiday, ones.boost, ones.fixedAirflow, ones.preheatOn])
        .toEqual([true, true, true, true]);
    }
  });

  it('unknown : causes distinguées et length = longueur réelle de notification', () => {
    const pad = (frame: Uint8Array): Uint8Array => {
      const padded = new Uint8Array(182);
      padded.set(frame);
      return padded;
    };
    const room = new Array<number>(10).fill(0);
    room[5] = 0x04; // discriminant pièce inattendu (attendu 0x03)
    expect(decodeNotification(pad(notification(0x02, room)))).toEqual({
      kind: 'unknown', type: 0x02, length: 182, reason: 'room-discriminant',
    });
    const count = new Array<number>(6).fill(0);
    count[0] = 0x03; // sous-type compteur inattendu (attendu 0x02)
    expect(decodeNotification(pad(notification(0x04, count)))).toEqual({
      kind: 'unknown', type: 0x04, length: 182, reason: 'history-count-discriminant',
    });
    // Type inconnu : ni longueur ni checksum vérifiés (écho 0x10 attendu).
    expect(decodeNotification(pad(new Uint8Array([0xa5, 0xb6, 0x10, 0, 0])))).toEqual({
      kind: 'unknown', type: 0x10, length: 182, reason: 'type',
    });
    // Voisins sains : discriminants attendus reconnus.
    room[5] = 0x03;
    expect(decodeNotification(notification(0x02, room))?.kind).toBe('room');
    count[0] = 0x02;
    expect(decodeNotification(notification(0x04, count))?.kind).toBe('history-count');
  });

  it('caractérisation : sondes sans discriminant, localisations libres', () => {
    const probes = new Array<number>(10).fill(0);
    probes[0] = 99; probes[1] = 20; probes[3] = 40;
    probes[5] = 98; probes[6] = 19; probes[8] = 55;
    // Asymétrie avec la pièce (discriminant exigé) : le tri par
    // localisation se fait en aval, le décodeur ne refuse rien ici.
    expect(decodeNotification(notification(0x03, probes))).toMatchObject({
      kind: 'probes', firstLocation: 99, secondLocation: 98,
    });
  });

  it('rejette checksum invalide et en-tête inconnu', () => {
    const bad = notification(0x02, new Array<number>(10).fill(0));
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 0xff;
    expect(decodeNotification(bad)).toMatchObject({ kind: 'invalid', reason: 'checksum' });
    expect(decodeNotification(new Uint8Array([0x00, 0x01, 0x02]))).toBeNull();
  });
});
