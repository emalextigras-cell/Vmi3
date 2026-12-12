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
    expect(toHex(commandFrame(3, 0))).toBe('a5b61006050300000000' + crc([0xa5, 0xb6, 0x10, 0x06, 0x05, 3, 0, 0, 0, 0]).toString(16).padStart(2, '0'));
    expect(commandFrame(3, 0)).toHaveLength(11);
    expect(() => commandFrame(256, 0)).toThrow(RangeError);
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

  it('rejette checksum invalide et en-tête inconnu', () => {
    const bad = notification(0x02, new Array<number>(10).fill(0));
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 0xff;
    expect(decodeNotification(bad)).toMatchObject({ kind: 'invalid', reason: 'checksum' });
    expect(decodeNotification(new Uint8Array([0x00, 0x01, 0x02]))).toBeNull();
  });
});
