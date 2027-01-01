import { describe, expect, it } from 'vitest';
import { HistoryAssembler, decodeHistoryFrame } from './history';
import { decodeNotification } from './vmi';
import { mergeHistoryRows, parseHistoryRow, type HistoryStore } from '../domain/history';

const hex = (s: string): Uint8Array =>
  new Uint8Array(s.match(/../g)!.map((b) => parseInt(b, 16)));

/**
 * Trames 0x30 réelles de la capture BTSnoop VMI+ (séquence 25, première
 * ligne datée), anonymisées : les 4 octets constants de session sont mis
 * à zéro et le checksum recalculé.
 */
const CAPTURE_ROW_FRAGMENTS = [
  'a5b630066e0000000019000100000a31322f31312f323032362031343a33313a30303b33353b3333373b313b30343b30303b32383b32353b30392c333b313b362e342e323b3138383b30313b30343b30303b343232353b34373b313236383b39393b310000000000000000000000000000000047',
  'a5b630066e000000001900010a00302c383b303137343b3039303b30333b3132313b303131323b313337373b3335343b31302c323b3030303b3030303b3030303b46553b46553b46553b3030303b30303b3030303b544558543b494e41435449463b310000000000000000000000000000000018',
  'a5b630066e000000001900011400322c393b31322c393b3039363b30382c37353b31322c393b3039373b30382c38343b4f46463b4f46463b4f46463b3b3b3b3b3b3b3b3b3b3b3b3b4f46463b3b3b3b3b3b4f46463b3b3b3b3b3b4f46463b3b3b3b3b3b000000000000000000000000000000007c',
  'a5b630066e000000001900011e004f46463b3b3b3b3b3b4f46463b3b3b3b3b3b4f46463b3b3b3b3b3b4f46463b3b3b3b3b3b4f46463b3b3b3b3b3b41535349532f30313b30343245463333413b3032342c333b3035372c303b30000000000000000000000000000000003b00000000000000001c',
  'a5b630066e0000000019000128003030303b3035343b00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000069',
];

/** Construit une trame 0x30 valide façon capture (116 octets). */
function historyFrame(sequence: number, chunkIndex: number, text: string): Uint8Array {
  const bytes = new Uint8Array(116);
  bytes.set([0xa5, 0xb6, 0x30, 0x06, 0x6e], 0);
  bytes[9] = sequence & 0xff; bytes[10] = sequence >> 8;
  bytes[11] = 5; bytes[12] = chunkIndex;
  for (let i = 0; i < text.length && 14 + i < 99; i++) bytes[14 + i] = text.charCodeAt(i) & 0xff;
  let checksum = 0;
  for (let i = 2; i < 114; i++) checksum ^= bytes[i] ?? 0;
  bytes[115] = checksum;
  return bytes;
}

describe('protocole historique (capture VMI+)', () => {
  it('décode les fragments réels de la capture et réassemble la ligne datée', () => {
    const lines: string[] = [];
    const assembler = new HistoryAssembler((line, isHeader) => { if (!isHeader) lines.push(line); });
    // En-tête CSV d'abord, comme dans le flux réel.
    const header = historyFrame(24, 0, 'Date;Event;Vol(m3);mode\r');
    const decodedHeader = decodeHistoryFrame(header);
    expect(decodedHeader.valid).toBe(true);
    if (decodedHeader.valid) assembler.accept(decodedHeader.fragment);
    for (const fragmentHex of CAPTURE_ROW_FRAGMENTS) {
      const decoded = decodeNotification(hex(fragmentHex));
      expect(decoded?.kind).toBe('history');
      if (decoded?.kind === 'history' && decoded.valid) {
        expect(decoded.sequence).toBe(25);
        expect(assembler.accept(decoded)).toBe(true);
      }
    }
    assembler.finish();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('12/11/2026 14:31:00;35;337;');
    expect(parseHistoryRow(lines[0] ?? '')?.key).toBe('12/11/2026 14:31:00|188');
    expect(assembler.stats.gaps).toBe(1); // saut 24→25 de la fixture isolée
  });

  it('payload vide refusé, voisin sain d’un caractère accepté', () => {
    // Aucun fragment vide dans la capture : l'accepter ferait avancer
    // l'assembleur et pourrait certifier une ligne incomplète.
    expect(decodeHistoryFrame(historyFrame(0, 0, '')))
      .toEqual({ valid: false, reason: 'payload' });
    expect(decodeNotification(historyFrame(0, 0, '')))
      .toMatchObject({ kind: 'history', valid: false, reason: 'payload' });
    const neighbour = decodeHistoryFrame(historyFrame(0, 0, 'x'));
    expect(neighbour.valid).toBe(true);
    if (neighbour.valid) expect(neighbour.fragment.payload).toHaveLength(1);
  });

  it('caractérisation : 85 caractères terminés acceptés, sans zéro accepté aussi', () => {
    const full = decodeHistoryFrame(historyFrame(0, 0, 'x'.repeat(85)));
    expect(full.valid).toBe(true);
    if (full.valid) expect(full.fragment.payload).toHaveLength(85);
    // Sans zéro dans la zone observée : accepté aujourd'hui. La longueur
    // maximale firmware n'est pas prouvée, donc pas de refus durci ici.
    const unterminated = historyFrame(0, 0, 'x'.repeat(85));
    unterminated[99] = 'y'.charCodeAt(0);
    let checksum = 0;
    for (let i = 2; i < 114; i++) checksum ^= unterminated[i] ?? 0;
    unterminated[115] = checksum;
    const decoded = decodeHistoryFrame(unterminated);
    expect(decoded.valid).toBe(true);
    if (decoded.valid) expect(decoded.fragment.payload.length).toBeGreaterThan(85);
  });

  it('checksum invalide : trame rejetée et ligne condamnée', () => {
    const bad = historyFrame(0, 0, 'Date;Event;\r');
    bad[115] = (bad[115] ?? 0) ^ 0xff;
    expect(decodeHistoryFrame(bad)).toEqual({ valid: false, reason: 'checksum' });
    const decoded = decodeNotification(bad);
    expect(decoded).toMatchObject({ kind: 'history', valid: false, reason: 'checksum' });
  });

  it('trou de fragment : lacune comptée, ligne écartée, reprise à la séquence suivante', () => {
    const lines: string[] = [];
    const assembler = new HistoryAssembler((line, isHeader) => { if (!isHeader) lines.push(line); });
    const feed = (seq: number, chunk: number, text: string): boolean => {
      const decoded = decodeHistoryFrame(historyFrame(seq, chunk, text));
      return decoded.valid ? assembler.accept(decoded.fragment) : false;
    };
    expect(feed(0, 0, 'Date;Event;\r')).toBe(true);
    expect(feed(1, 0, '\n01/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;42;')).toBe(true);
    expect(feed(1, 20, 'fragment après trou')).toBe(false); // chunk 10 manquant
    expect(feed(1, 30, 'suite condamnée')).toBe(false);
    expect(assembler.stats.gaps).toBeGreaterThan(0);
    expect(feed(2, 0, '\n02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;')).toBe(true);
    assembler.finish();
    expect(lines.some((l) => l.includes('01/01/2026'))).toBe(false);
  });

  it('fin sur ligne datée tronquée : incident compté, pas de fin propre', () => {
    const lines: string[] = [];
    const assembler = new HistoryAssembler((line, isHeader) => { if (!isHeader) lines.push(line); });
    const feed = (seq: number, chunk: number, text: string): boolean => {
      const decoded = decodeHistoryFrame(historyFrame(seq, chunk, text));
      return decoded.valid ? assembler.accept(decoded.fragment) : false;
    };
    expect(feed(0, 0, 'Date;Event;\r\n')).toBe(true);
    expect(feed(1, 0, '01/01/2026 10:00:00;1;2;')).toBe(true);
    assembler.finish();
    expect(lines).toEqual([]);
    expect(assembler.stats.gaps).toBe(1);
  });

  it('doublon identique ignoré sans lacune', () => {
    const assembler = new HistoryAssembler(() => {});
    const decoded = decodeHistoryFrame(historyFrame(0, 0, 'Date;Event;\r'));
    if (!decoded.valid) throw new Error('fixture invalide');
    expect(assembler.accept(decoded.fragment)).toBe(true);
    expect(assembler.accept(decoded.fragment)).toBe(false);
    expect(assembler.stats.duplicates).toBe(1);
    expect(assembler.stats.gaps).toBe(0);
  });

  it('déduplication stockage : complète remplace partielle, tri décroissant', () => {
    const store: HistoryStore = { header: null, rows: [] };
    const row = parseHistoryRow('02/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;43;')!;
    expect(mergeHistoryRows(store, [{ ...row, partial: true }])).toBe(1);
    expect(mergeHistoryRows(store, [{ ...row, partial: false }])).toBe(0);
    expect(store.rows[0]?.partial).toBe(false);
    const older = parseHistoryRow('01/01/2026 10:00:00;1;2;3;4;5;6;7;8;9;10;42;')!;
    mergeHistoryRows(store, [{ ...older, partial: false }]);
    expect(store.rows.map((r) => r.date)).toEqual(['02/01/2026 10:00:00', '01/01/2026 10:00:00']);
  });
});
