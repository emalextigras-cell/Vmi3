import { describe, expect, it } from 'vitest';
import { zipStored } from './zip';

describe('zipStored', () => {
  it('archive vide : seulement le répertoire central final', () => {
    const buf = new Uint8Array(zipStored([], new Date(2026, 11, 23)));
    expect(buf.length).toBe(22);
    expect(new DataView(buf.buffer).getUint32(0, true)).toBe(0x06054b50);
  });
  it('un fichier UTF-8 : signatures locale, centrale et finale présentes', () => {
    const buf = new Uint8Array(zipStored(
      [{ name: 'relevé.csv', content: 'a;b\n1;2\n' }], new Date(2026, 11, 23)));
    const view = new DataView(buf.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    const text = new TextDecoder().decode(buf);
    expect(text).toContain('relevé.csv');
    expect(text).toContain('a;b');
    expect(view.getUint32(buf.length - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(buf.length - 22 + 10, true)).toBe(1);
  });
});

describe('zipStored aller-retour', () => {
  it('relecture complète : noms, contenu accents, CRC vérifiés', () => {
    const files = [
      { name: 'relevé-été.csv', content: 'température;humidité\n21,5;55\n' },
      { name: 'dictionnaire.txt', content: 'ΔHA en g/m³, pas g/kg.\n' },
    ];
    const buf = new Uint8Array(zipStored(files, new Date(2026, 11, 23)));
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    // Répertoire central final : nombre d'entrées et décalage du central.
    const endAt = buf.length - 22;
    expect(view.getUint16(endAt + 10, true)).toBe(files.length);
    let at = view.getUint32(endAt + 16, true);
    const decoder = new TextDecoder();
    const read: { name: string; content: string }[] = [];
    for (let i = 0; i < files.length; i++) {
      expect(view.getUint32(at, true)).toBe(0x02014b50);
      const crc = view.getUint32(at + 16, true);
      const size = view.getUint32(at + 20, true);
      const nameLen = view.getUint16(at + 28, true);
      const extraLen = view.getUint16(at + 30, true);
      const commentLen = view.getUint16(at + 32, true);
      const localAt = view.getUint32(at + 42, true);
      const name = decoder.decode(buf.subarray(at + 46, at + 46 + nameLen));
      // En-tête local correspondant, puis contenu stored tel quel.
      expect(view.getUint32(localAt, true)).toBe(0x04034b50);
      const localNameLen = view.getUint16(localAt + 26, true);
      const localExtraLen = view.getUint16(localAt + 28, true);
      const dataAt = localAt + 30 + localNameLen + localExtraLen;
      const data = buf.subarray(dataAt, dataAt + size);
      // CRC32 recalculé indépendamment.
      let c = 0xffffffff;
      for (const byte of data) {
        c ^= byte;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      expect((c ^ 0xffffffff) >>> 0).toBe(crc);
      read.push({ name, content: decoder.decode(data) });
      at += 46 + nameLen + extraLen + commentLen;
    }
    expect(read).toEqual(files);
  });
});
