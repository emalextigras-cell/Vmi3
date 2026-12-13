/**
 * Transfert d'historique VMI — extrait de session.ts (audit 13/12/2026,
 * découpage sans changement de comportement). État, timers et fin du
 * transfert vivent ici ; la session orchestre connexion/polling et
 * fournit les dépendances (écriture GATT, journal, wake lock…).
 * Aucune commande manuelle : seules les lectures 0x2C/0x20/0x22.
 */
import { commandFrame, type VmiNotification } from '../protocol/vmi';
import { HISTORY_REGISTERS, HistoryAssembler } from '../protocol/history';
import {
  baselineKeys, loadHistory, mergeHistoryRows, parseHistoryRow, saveHistory,
  type HistoryRow, type HistoryStore, type StorageLike,
} from '../domain/history';
import type { HistorySnapshot } from './types';
import { errorMessage, sleep } from './session-helpers';

export interface HistoryTimeouts {
  historyInactivityMs: number;
  historyNoLineMs: number;
  historyMaxMs: number;
  historyDrainSilenceMs: number;
  historyDrainMaxMs: number;
  historyFirstLineMs: number;
  historyResponseMs: number;
}

export interface HistoryTransferDeps {
  now: () => number;
  timeouts: HistoryTimeouts;
  storage: StorageLike | null | undefined;
  log: (step: string, message: string) => void;
  emit: () => void;
  writeFrameAndWait: (
    frame: Uint8Array<ArrayBuffer>, kind: string, ms: number,
  ) => Promise<VmiNotification | null>;
  isConnected: () => boolean;
  generation: () => number;
  isPolling: () => boolean;
  acquireWakeLock: () => void;
  releaseWakeLock: () => void;
  /** Une trame valide reçue : repousse le watchdog de la session. */
  markValidFrame: () => void;
  /** Fin de transfert session vivante : reprise différée du polling. */
  onTransferFinished: () => void;
}

export class HistoryTransfer {
  private store: HistoryStore;
  private state: Omit<HistorySnapshot, 'store'> = {
    status: 'idle', announced: null, receivedRows: 0, newRows: 0,
    fragments: 0, gaps: 0, invalidFrames: 0, message: null,
  };
  private assembler: HistoryAssembler | null = null;
  private rows: HistoryRow[] = [];
  private baseline = new Set<string>();
  private knownStreak = 0;
  private inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private noLineTimer: ReturnType<typeof setTimeout> | null = null;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private firstLineTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFrameAt = 0;
  private residualFragments = 0;
  private finishResolve: ((reason: string) => void) | null = null;
  private finishing = false;

  constructor(private readonly deps: HistoryTransferDeps) {
    this.store = loadHistory(deps.storage);
  }

  get active(): boolean { return this.assembler !== null; }

  /** Copie défensive : le snapshot n'expose plus le store vivant (audit). */
  snapshot(): HistorySnapshot {
    return { ...this.state, store: { ...this.store, rows: [...this.store.rows] } };
  }

  /** Trame historique décodée (valide ou non) reçue par la session. */
  handleHistoryFrame(
    decoded: Extract<VmiNotification, { kind: 'history' }>, byteLength: number,
  ): void {
    this.lastFrameAt = this.deps.now();
    if (!this.assembler) { this.residualFragments++; return; }
    if (decoded.valid) {
      if (this.assembler.accept(decoded)) this.onFragment();
    } else {
      this.onInvalid(decoded.reason, byteLength);
    }
  }

  /** Trame indécodable pendant un transfert (en-tête absent…). */
  handleInvalid(reason: string, byteLength: number): void {
    if (!this.assembler) return;
    this.lastFrameAt = this.deps.now();
    this.onInvalid(reason, byteLength);
  }

  /** Fin forcée si un transfert est en cours (déconnexion). */
  finishIfActive(reason: string): void {
    if (this.assembler) this.finish(reason, false);
  }

  /**
   * Téléchargement de l'historique (séquence vérifiée capture VMI+ / Vmi2) :
   * 0x2C → 0x50, 0x20 → compteur annoncé, 0x22 → flood 0x30.
   * Polling suspendu pendant le transfert ; fin sur compteur atteint,
   * borne déjà connue (transfert certifié précédent), inactivité 20 s
   * ou annulation. Session longue recommandée : ne pas déconnecter.
   */
  async download(): Promise<void> {
    if (!this.deps.isConnected()) {
      this.deps.log('history', 'ignoré : non connecté');
      return;
    }
    if (this.assembler) {
      this.deps.log('history', 'ignoré : transfert déjà en cours');
      return;
    }
    const gen = this.deps.generation();
    this.rows = [];
    this.baseline = baselineKeys(this.store);
    this.knownStreak = 0;
    if (this.baseline.size > 0) {
      this.deps.log('history', `${this.baseline.size} ligne(s) déjà connue(s) localement : arrêt dès recouvrement confirmé`);
    }
    this.state = {
      status: 'downloading', announced: null, receivedRows: 0, newRows: 0,
      fragments: 0, gaps: 0, invalidFrames: 0,
      message: 'Préparation du transfert… garde la session ouverte (plusieurs minutes).',
    };
    this.assembler = new HistoryAssembler((line, isHeader) => {
      if (isHeader) {
        this.store = { ...this.store, header: line };
        this.deps.log('history', 'en-tête CSV reçu');
        return;
      }
      const parsed = parseHistoryRow(line);
      if (!parsed) {
        this.deps.log('history', `ligne datée invalide ignorée : ${line.slice(0, 40)}…`);
        return;
      }
      this.state.receivedRows++;
      this.armNoLine();
      if (this.baseline.has(parsed.key)) {
        // Recouvrement avec l'historique local (ordre décroissant) :
        // 3 lignes connues consécutives confirment qu'on a atteint les
        // dates déjà téléchargées — arrêt, même si le transfert
        // précédent avait des lacunes (lignes partielles incluses).
        this.knownStreak++;
        if (this.knownStreak >= 3) {
          this.deps.log('history', `arrêt à la date déjà connue (${parsed.date}) : `
            + `${this.knownStreak} lignes consécutives déjà présentes localement`);
          this.finish('date déjà connue atteinte', this.state.gaps === 0);
          return;
        }
      } else {
        this.knownStreak = 0;
      }
      this.rows.push({ ...parsed, partial: true });
      if (this.state.announced !== null && this.state.receivedRows >= this.state.announced) {
        this.finish('compteur annoncé atteint', this.state.gaps === 0);
      }
      this.deps.emit();
    }, { knownHeader: this.store.header !== null });
    this.deps.emit();
    // Garantie au démarrage du transfert (déjà demandé à la connexion,
    // mais libéré après un transfert précédent ou par le système).
    this.deps.acquireWakeLock();
    this.deps.log('history', 'démarrage : polling suspendu pendant le transfert');
    // Laisse finir un polling en cours avant les écritures du transfert.
    while (this.deps.isPolling() && gen === this.deps.generation()) await sleep(25);
    if (gen !== this.deps.generation() || !this.assembler) return;
    // Drainage : après une annulation, la VMI continue d'émettre le flood
    // précédent ; démarrer par-dessus désynchronise séquences et en-tête
    // (cas réel : compteur non reçu, 2 400 fragments, 0 ligne). On attend
    // un silence borné avant la séquence 0x2C/0x20/0x22.
    if (this.residualFragments > 0 || this.deps.now() - this.lastFrameAt < this.deps.timeouts.historyDrainSilenceMs) {
      this.deps.log('history', `drainage du flood précédent (${this.residualFragments} fragment(s) résiduel(s)) : attente de silence…`);
      const drainStart = this.deps.now();
      while (gen === this.deps.generation() && this.assembler
        && this.deps.now() - this.lastFrameAt < this.deps.timeouts.historyDrainSilenceMs
        && this.deps.now() - drainStart < this.deps.timeouts.historyDrainMaxMs) {
        await sleep(50);
      }
      this.deps.log('history', this.deps.now() - this.lastFrameAt >= this.deps.timeouts.historyDrainSilenceMs
        ? 'silence obtenu, démarrage du transfert'
        : 'drainage borné atteint, démarrage malgré le flood résiduel (resynchronisation active)');
    }
    this.residualFragments = 0;
    if (gen !== this.deps.generation() || !this.assembler) return;

    const done = new Promise<string>((resolve) => { this.finishResolve = resolve; });
    try {
      this.deps.log('history.prepare', 'registre 0x2C');
      await this.deps.writeFrameAndWait(commandFrame(HISTORY_REGISTERS.prepare, 0),
        'history-prepare', this.deps.timeouts.historyResponseMs);
      if (!this.assembler) return;
      this.deps.log('history.count', 'registre 0x20 : demande du compteur');
      const count = await this.deps.writeFrameAndWait(commandFrame(HISTORY_REGISTERS.count, 0),
        'history-count', this.deps.timeouts.historyResponseMs);
      if (!this.assembler) return;
      if (count?.kind === 'history-count') {
        this.state.announced = count.count;
        this.state.message = `${count.count} lignes annoncées · réception en cours…`;
        this.deps.log('history.count', `${count.count} lignes annoncées par la VMI`);
      } else {
        this.deps.log('history.count', 'compteur non reçu, transfert poursuivi sans total annoncé');
      }
      this.deps.emit();
      this.deps.log('history.start', 'registre 0x22 : début du flood 0x30');
      const started = await this.deps.writeFrameAndWait(commandFrame(HISTORY_REGISTERS.start, 0),
        'history', 1); // pas de réponse attendue : écriture seule, flood ensuite
      void started;
      if (!this.assembler) return;
      this.armInactivity();
      this.armNoLine();
      this.armMax();
      this.armFirstLine();
      const reason = await done;
      this.deps.log('history', `transfert terminé : ${reason}`);
    } catch (e) {
      this.finish(`erreur : ${errorMessage(e)}`, false);
    }
  }

  /** Efface l'historique BLE local (confirmation côté UI). */
  clear(): void {
    this.store = { header: null, rows: [] };
    saveHistory(this.store, this.deps.storage);
    this.deps.log('history', 'historique local effacé par l’utilisateur');
    this.deps.emit();
  }

  /** Restaure des lignes d'historique depuis une sauvegarde (fusion dédupliquée). */
  restoreLines(lines: string[], header: string | null): number {
    const rows = lines
      .map((line) => parseHistoryRow(line))
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .map((r) => ({ ...r, partial: false }));
    if (header && !this.store.header) this.store.header = header;
    const added = mergeHistoryRows(this.store, rows);
    saveHistory(this.store, this.deps.storage);
    this.deps.log('history', `restauration sauvegarde : ${added} ligne(s) ajoutée(s)`);
    this.deps.emit();
    return added;
  }

  /** Annulation manuelle : la VMI peut continuer d'émettre, on ignore. */
  cancel(): void {
    if (!this.assembler) return;
    this.deps.log('history', 'annulation demandée par l’utilisateur');
    this.finish('annulé', false);
    this.state = { ...this.state, status: 'cancelled' };
    this.deps.emit();
  }

  private armInactivity(): void {
    if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
    this.inactivityTimer = setTimeout(() => {
      this.finish(
        `inactivité ${Math.round(this.deps.timeouts.historyInactivityMs / 1000)} s sans fragment`,
        this.state.gaps === 0 && this.state.announced !== null
          && this.state.receivedRows >= this.state.announced);
    }, this.deps.timeouts.historyInactivityMs);
  }

  private armNoLine(): void {
    if (!this.assembler) return;
    if (this.noLineTimer) clearTimeout(this.noLineTimer);
    this.noLineTimer = setTimeout(() => {
      this.deps.log('history', `aucune nouvelle ligne utile depuis ${Math.round(this.deps.timeouts.historyNoLineMs / 1000)} s`
        + ` (${this.state.receivedRows}${this.state.announced !== null ? `/${this.state.announced}` : ''}) : fin du transfert, lignes conservées`);
      this.finish('aucune nouvelle ligne utile', false);
    }, this.deps.timeouts.historyNoLineMs);
  }

  private armMax(): void {
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.maxTimer = setTimeout(() => {
      this.deps.log('history', `durée maximale de transfert atteinte (${Math.round(this.deps.timeouts.historyMaxMs / 60_000)} min) : fin, lignes conservées`);
      this.finish('durée maximale atteinte', false);
    }, this.deps.timeouts.historyMaxMs);
  }

  private armFirstLine(): void {
    if (this.firstLineTimer) clearTimeout(this.firstLineTimer);
    this.firstLineTimer = setTimeout(() => {
      if (!this.assembler || this.state.receivedRows > 0) return;
      const stats = this.assembler.stats;
      this.deps.log('history', `échec rapide : aucune ligne assemblée après ${Math.round(this.deps.timeouts.historyFirstLineMs / 1000)} s`
        + ` (${stats.fragmentsAccepted} fragments, en-tête ${stats.headerSeen ? 'reçu' : 'jamais reçu'},`
        + ` ${stats.discardedLines} ligne(s) écartée(s), ${stats.invalidFrames} trame(s) invalide(s))`);
      this.finish('aucune ligne assemblée (en-tête manqué ?)', false);
    }, this.deps.timeouts.historyFirstLineMs);
  }

  private onFragment(): void {
    const stats = this.assembler?.stats;
    if (!stats) return;
    this.state.fragments = stats.fragmentsAccepted;
    this.state.gaps = stats.gaps;
    this.state.invalidFrames = stats.invalidFrames;
    this.deps.markValidFrame();
    if (stats.fragmentsAccepted % 100 === 0) {
      this.deps.log('history', `${stats.fragmentsAccepted} fragments · ${this.state.receivedRows}`
        + `${this.state.announced !== null ? `/${this.state.announced}` : ''} lignes`);
    }
    this.armInactivity();
    // Émission coalescée : ~14 fragments/s ne doivent pas re-rendre
    // toute l'UI à chaque fragment (audit performance 13/12/2026).
    if (stats.fragmentsAccepted % 25 === 0) this.deps.emit();
  }

  private onInvalid(reason: string, byteLength?: number): void {
    if (!this.assembler) return;
    this.assembler.acceptInvalid();
    const stats = this.assembler.stats;
    this.state.gaps = stats.gaps;
    this.state.invalidFrames = stats.invalidFrames;
    this.deps.log('history', `trame invalide (${reason}${byteLength !== undefined ? `, ${byteLength} octets` : ''}) : ligne condamnée, transfert marqué lacunaire`);
    // Pas de réarmement : un flot de trames invalides ne doit pas
    // prolonger le transfert indéfiniment (cas réel 747/824, 120 lacunes).
    this.deps.emit();
  }


  private finish(reason: string, certified: boolean): void {
    if (!this.assembler || this.finishing) return;
    this.finishing = true;
    try {
      this.assembler.finish();
    } finally {
      this.finishing = false;
    }
    const stats = this.assembler.stats;
    this.assembler = null;
    for (const key of ['inactivityTimer', 'noLineTimer', 'maxTimer', 'firstLineTimer'] as const) {
      if (this[key]) { clearTimeout(this[key]); this[key] = null; }
    }
    const rows = this.rows.map((r) => ({ ...r, partial: !certified }));
    this.rows = [];
    const added = mergeHistoryRows(this.store, rows);
    const saved = saveHistory(this.store, this.deps.storage);
    this.state = {
      ...this.state,
      status: reason === 'annulé' ? 'cancelled' : 'done',
      newRows: added,
      fragments: stats.fragmentsAccepted,
      gaps: stats.gaps,
      invalidFrames: stats.invalidFrames,
      message: `Terminé (${reason}) : ${this.state.receivedRows} lignes reçues, `
        + `${added} nouvelles, ${this.store.rows.length} au total en local`
        + `${stats.gaps > 0 ? ` · ${stats.gaps} incident(s) de réception` : ''}`
        + `${this.state.announced !== null && this.state.receivedRows < this.state.announced
          ? ` · ~${this.state.announced - this.state.receivedRows} ligne(s) annoncée(s) non reçue(s)` : ''}`
        + `${saved ? '' : ' · stockage local indisponible'}.`,
    };
    this.deps.log('history.finish', this.state.message ?? reason);
    // Reprise de session après transfert (constat 13/12/2026) : le watchdog
    // ne doit pas compter le temps du transfert, l'écran reste maintenu tant
    // que la session vit, et le polling repart immédiatement.
    this.deps.markValidFrame();
    if (this.deps.isConnected()) {
      this.deps.acquireWakeLock();
      this.deps.onTransferFinished();
    } else {
      this.deps.releaseWakeLock();
    }
    const finish = this.finishResolve;
    this.finishResolve = null;
    finish?.(reason);
    this.deps.emit();
  }
}
