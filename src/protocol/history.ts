/**
 * Protocole historique VMI — pur, sans navigateur ni React.
 * Vérifié le 2026-12-12 contre la capture BTSnoop VMI+ d'Alexis et
 * l'implémentation Vmi2 (bluetooth-decoder.js, bluetooth-history-stream.js,
 * bluetooth-runtime.js, sync.js) : concordance complète, voir
 * docs/btsnoop-vmiplus-analyse.md.
 *
 * Séquence : registre 0x2C → réponse 0x50 ; 0x20 → 0x04 compteur de lignes
 * annoncées ; 0x22 → flood de trames 0x30 sans acquittement ni pagination.
 * Trame 0x30 : séquence u16 (octets 9-10), type de bloc (11), index de
 * fragment (12, pas de 10), texte CSV latin-1 dès l'octet 14, checksum XOR
 * octets 2..114, valeur octet 115, longueur déclarée 116.
 */
export const HISTORY_REGISTERS = { prepare: 0x2c, count: 0x20, start: 0x22 } as const;
/** Fragments par ligne datée dans la capture (index 0,10,20,30,40). */
export const FRAGMENTS_PER_DATED_ROW = 5;

export interface HistoryFragment {
  sequence: number;
  chunkIndex: number;
  blockType: number;
  payload: Uint8Array;
}

export type HistoryFrameDecode =
  | { valid: true; fragment: HistoryFragment }
  | { valid: false; reason: 'truncated' | 'length' | 'checksum' | 'header' };

/** Décode une trame 0x30 (checksum déjà vérifié par l'appelant ou ici). */
export function decodeHistoryFrame(bytes: Uint8Array): HistoryFrameDecode {
  if (bytes.length < 5 || bytes[0] !== 0xa5 || bytes[1] !== 0xb6 || bytes[2] !== 0x30) {
    return { valid: false, reason: 'header' };
  }
  const frameLength = (bytes[4] ?? 0) + 6;
  if (frameLength < 116) return { valid: false, reason: 'length' };
  if (bytes.length < frameLength) return { valid: false, reason: 'truncated' };
  let checksum = 0;
  for (let i = 2; i < frameLength - 2; i++) checksum ^= bytes[i] ?? 0;
  if (checksum !== bytes[frameLength - 1]) return { valid: false, reason: 'checksum' };
  let end = 14;
  const payloadEnd = frameLength - 1;
  while (end < payloadEnd && bytes[end] !== 0) end++;
  return {
    valid: true,
    fragment: {
      sequence: (bytes[9] ?? 0) | ((bytes[10] ?? 0) << 8),
      chunkIndex: bytes[12] ?? 0,
      blockType: bytes[11] ?? 0,
      payload: bytes.slice(14, end),
    },
  };
}

const DATED_ROW_START = /^\s*\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}:\d{2};/;

export interface HistoryAssemblerStats {
  fragmentsAccepted: number;
  duplicates: number;
  gaps: number;
  invalidFrames: number;
  lastSequence: number | null;
  headerSeen: boolean;
  /** Lignes datées acceptées sans en-tête CSV (resynchronisation). */
  headerMissing: boolean;
  /** Lignes de métadonnées écartées avant l'en-tête/les données. */
  discardedLines: number;
}

/**
 * Réassemblage du flux 0x30 avec garde d'intégrité (port simplifié et typé
 * de bluetooth-history-stream.js + bluetooth-runtime.js de Vmi2) :
 * - fragments acceptés uniquement dans l'ordre séquence/index attendu ;
 * - doublon identique ignoré, doublon contradictoire = lacune ;
 * - trou/désordre/checksum invalide : ligne courante condamnée, ses
 *   fragments restants ignorés jusqu'à la séquence suivante ;
 * - lignes complètes émises via le callback (en-tête Date;Event; puis
 *   lignes datées). Le séparateur arrive souvent au fragment 0 suivant.
 */
export class HistoryAssembler {
  private sequence: number | null = null;
  private expectedChunk = 0;
  private skippedSequence: number | null = null;
  private seen = new Map<string, string>();
  private buffer = '';
  private dataStarted = false;
  private currentDated = false;
  private header: string | null = null;
  readonly stats: HistoryAssemblerStats = {
    fragmentsAccepted: 0, duplicates: 0, gaps: 0, invalidFrames: 0,
    lastSequence: null, headerSeen: false, headerMissing: false, discardedLines: 0,
  };

  constructor(
    private readonly onLine: (line: string, isHeader: boolean) => void,
    options: { knownHeader?: boolean } = {},
  ) {
    // En-tête déjà connu d'un transfert précédent : les lignes datées
    // sont acceptées d'emblée, même si l'en-tête ne repasse pas.
    if (options.knownHeader) { this.dataStarted = true; this.stats.headerSeen = true; }
  }

  get headerLine(): string | null { return this.header; }

  /** Trame 0x30 invalide (checksum etc.) : condamne la ligne courante. */
  acceptInvalid(): void {
    this.stats.invalidFrames++;
    this.stats.gaps++;
    this.flushCompleteBuffer();
    this.buffer = '';
    if (this.sequence !== null) this.skippedSequence = this.sequence;
  }

  accept(fragment: HistoryFragment): boolean {
    const { sequence, chunkIndex } = fragment;
    const payload = new TextDecoder('latin1').decode(fragment.payload);
    if (!Number.isSafeInteger(sequence) || sequence < 0
      || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex % 10 !== 0) {
      this.stats.gaps++;
      return false;
    }
    const key = `${sequence}:${chunkIndex}`;
    const previous = this.seen.get(key);
    if (previous !== undefined) {
      if (previous === payload) { this.stats.duplicates++; return false; }
      this.stats.gaps++;
      this.buffer = '';
      this.skippedSequence = sequence;
      return false;
    }
    if (this.sequence === null) {
      if (sequence !== 0 || chunkIndex !== 0) this.stats.gaps++;
      this.sequence = sequence;
      this.expectedChunk = 0;
    } else if (sequence < this.sequence) {
      this.stats.gaps++;
      return false;
    } else if (sequence > this.sequence) {
      // Seules les lignes datées ont un nombre de fragments attendu (5) ;
      // les métadonnées enchaînent les séquences avec un buffer continu.
      const previousIncomplete = this.currentDated
        && this.expectedChunk < FRAGMENTS_PER_DATED_ROW * 10;
      if (sequence !== this.sequence + 1 || chunkIndex !== 0 || previousIncomplete) {
        this.stats.gaps++;
        if (previousIncomplete) this.buffer = '';
      }
      this.drainLines();
      this.seen.clear();
      this.sequence = sequence;
      this.expectedChunk = 0;
      this.skippedSequence = null;
    }
    if (this.skippedSequence === sequence) return false;
    if (chunkIndex !== this.expectedChunk) {
      this.stats.gaps++;
      this.skippedSequence = sequence;
      this.buffer = '';
      return false;
    }
    if (chunkIndex === 0) this.currentDated = DATED_ROW_START.test(payload);
    this.seen.set(key, payload);
    this.expectedChunk += 10;
    this.stats.fragmentsAccepted++;
    this.stats.lastSequence = sequence;
    this.buffer += payload;
    this.drainLines();
    // Ligne datée complète (5 fragments) : émettre sans attendre le
    // séparateur du fragment suivant, absent en fin de transfert.
    if (this.currentDated && this.expectedChunk >= FRAGMENTS_PER_DATED_ROW * 10 && this.buffer) {
      const line = this.buffer;
      this.buffer = '';
      this.emitLine(line);
    }
    return true;
  }

  /** Fin de transfert : émet la dernière ligne si elle est complète. */
  finish(): void {
    this.flushCompleteBuffer();
    this.buffer = '';
  }

  private previousLineComplete(): boolean {
    return !this.currentDated
      || this.expectedChunk >= FRAGMENTS_PER_DATED_ROW * 10;
  }

  private flushCompleteBuffer(): void {
    if (!this.buffer) return;
    const lines = this.buffer.split(/\r\n|\n|\r/);
    const rest = lines.pop() ?? '';
    for (const line of lines) this.emitLine(line);
    if (rest && this.previousLineComplete()) this.emitLine(rest);
    this.buffer = '';
  }

  private drainLines(): void {
    const parts = this.buffer.split(/\r\n|\n|\r(?!$)/);
    this.buffer = parts.pop() ?? '';
    for (const line of parts) this.emitLine(line);
  }

  private emitLine(line: string): void {
    if (!line.trim()) return;
    if (!this.dataStarted) {
      if (line.trimStart().startsWith('Date;Event;')) {
        this.dataStarted = true;
        this.header = line;
        this.stats.headerSeen = true;
        this.onLine(line, true);
        return;
      }
      if (DATED_ROW_START.test(line)) {
        // Resynchronisation (cas réel 13/12/2026 : 2 400 fragments, 0 ligne
        // parce que l'en-tête avait été manqué après annulation) : une
        // ligne datée complète suffit à démarrer, on ne jette plus tout.
        this.dataStarted = true;
        this.stats.headerMissing = true;
        this.onLine(line, false);
        return;
      }
      this.stats.discardedLines++;
      return; // métadonnées d'en-tête ignorées, comme Vmi2
    }
    if (DATED_ROW_START.test(line)) this.onLine(line, false);
  }
}
