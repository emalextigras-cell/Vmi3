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
  abandonAbsentPartials, abandonedPartialCount, activePartialCount,
  baselineKeys, defaultLegacyStorage, historyRetentionLevel, mergeHistoryRows,
  parseHistoryRow, readLegacyHistory, removeLegacyHistory, writeLegacyHistory,
  HISTORY_MAX_ROWS, HISTORY_WARN_ROWS,
  type HistoryRow, type HistoryStore, type StorageLike,
} from '../domain/history';
import {
  appendClockJournalEntry, clearBleHistory, loadBleHistory,
  loadClockJournalStrict, mergeClockJournal, repairClockJournal,
  saveBleHistoryRows,
  type HistorySaveResult,
} from '../domain/storage';
import {
  makeClockJournalEntry, CLOCK_JOURNAL_MAX, type ClockJournalEntry,
} from '../domain/clock-journal';
import type { HistorySnapshot } from './types';
import { errorMessage, sleep } from './session-helpers';

/** Lignes reçues entre deux enregistrements intermédiaires IndexedDB. */
export const INCREMENTAL_PERSIST_EVERY = 50;

export interface HistoryTimeouts {
  historyInactivityMs: number;
  historyNoLineMs: number;
  historyMaxMs: number;
  historyDrainSilenceMs: number;
  historyDrainSafetyMs: number;
  historyFirstLineMs: number;
  historyResponseMs: number;
}

export interface HistoryRestoreResult {
  added: number;
  /** false si ni IndexedDB ni le secours local n'ont accepté l'écriture. */
  saved: boolean;
  /** Lignes fournies mais illisibles, jamais fusionnées. */
  rejected: number;
  /** Raison d'un refus explicite, par exemple transfert en cours. */
  refused?: string;
}

export interface HistoryTransferDeps {
  now: () => number;
  timeouts: HistoryTimeouts;
  /** Ancien stockage localStorage (migration + secours), injectable. */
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
  private store: HistoryStore = { header: null, rows: [] };
  private clockJournal: ClockJournalEntry[] = [];
  /** Première ligne datée du transfert en cours déjà journalisée. */
  private clockJournalRecorded = false;
  private state: Omit<HistorySnapshot, 'store' | 'clockJournal'> = {
    status: 'idle', announced: null, receivedRows: 0, newRows: 0,
    fragments: 0, gaps: 0, invalidFrames: 0, message: null,
    storageState: 'loading', storageError: null,
  };
  /** Chargement IndexedDB + migration héritée, lancé à la construction. */
  private readonly ready: Promise<void>;
  private assembler: HistoryAssembler | null = null;
  private rows: HistoryRow[] = [];
  private baseline = new Set<string>();
  /** Sous-ensemble certifié (non partiel) de la borne : seul lui arme l'arrêt. */
  private baselineCertified = new Set<string>();
  /** « Tout retélécharger » : aucun arrêt anticipé, même certifié. */
  private fullDownload = false;
  private partialOverlapLogged = false;
  private knownStreak = 0;
  /**
   * Arrêt anticipé armé pour ce transfert : dès qu'il existe au moins
   * 3 lignes locales certifiées à date plausible pouvant former une
   * borne (voir download), indépendamment du nombre total de
   * partielles. Les dates d'horloge fausse (2018) ne comptent pas :
   * cas réel 14/12/2026, arrêt sur une date 2018 après 6 lignes.
   */
  private earlyStopArmed = false;
  /**
   * Flood résiduel après une fin anticipée (arrêt borne, annulation…) :
   * la VMI continue d'émettre tout son tampon, elle ne sait pas qu'on
   * a arrêté d'écouter. Tant que des fragments arrivent, la session
   * suspend le polling et le watchdog (voir drainingResidual) au lieu
   * de récolter « pas de réponse state » puis de couper la liaison
   * alors que la VMI émet encore (cas réel 14/12/2026).
   */
  private residualDraining = false;
  private residualFinishedAt = 0;
  private residualLogged = false;
  private inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private noLineTimer: ReturnType<typeof setTimeout> | null = null;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private firstLineTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFrameAt = 0;
  private residualFragments = 0;
  private finishResolve: ((reason: string) => void) | null = null;
  private finishing = false;
  /** Démarrage en cours (attente du chargement IndexedDB) : anti-doublon. */
  private starting = false;
  /** Effacement/restauration en cours : interdit un démarrage concurrent. */
  private mutating = false;
  /** Sauvegarde de fin de transfert en cours : les autres opérations l'attendent. */
  private pendingPersist: Promise<{ ok: boolean; note: string }> | null = null;
  /** L'erreur de stockage affichée vient d'une sauvegarde échouée (pas de la migration). */
  private persistErrorActive = false;
  /**
   * Persistance incrémentale (audit 13/12/2026, app tuée pendant le
   * transfert) : toutes les INCREMENTAL_PERSIST_EVERY lignes reçues, le
   * lot est upserté dans IndexedDB en partial=true, sans attendre la
   * fin. Si l'app est tuée, ces lignes survivent ; partielles, elles
   * seront recollectées dans le segment jusqu'à la borne du transfert
   * suivant, qui les certifiera si ce segment est propre (même
   * marqueur que l'annulation). Perte bornée à < 50 lignes, les plus récentes,
   * encore dans le tampon VMI. La chaîne sérialise les lots et la
   * sauvegarde finale l'attend (pendingPersist) : un lot tardif ne
   * peut ni rétrograder une ligne certifiée (règle d'upsert) ni
   * ressusciter après un effacement.
   */
  private persistedRows = 0;
  private incrementalPersist: Promise<void> = Promise.resolve();

  constructor(private readonly deps: HistoryTransferDeps) {
    this.ready = this.load();
  }

  private legacyStorage(): StorageLike | null {
    return this.deps.storage === undefined ? defaultLegacyStorage() : this.deps.storage;
  }

  /**
   * Chargement initial asynchrone (IndexedDB) avec migration sans perte
   * de l'ancien localStorage : voir loadBleHistory. Le snapshot part en
   * 'loading' puis émet dès que l'historique est là ; tout échec reste
   * visible (storageError) et les lignes récupérables sont affichées.
   */
  /** Fusion d'affichage du journal : dédupliquée, triée, bornée au plafond. */
  private mergeDisplayedClockJournal(
    entries: readonly ClockJournalEntry[],
  ): void {
    const byKey = new Map(this.clockJournal.map((e) => [
      `${e.receivedAt}|${e.rawDate}|${e.rawTimestamp}`, e]));
    for (const e of entries) {
      byKey.set(`${e.receivedAt}|${e.rawDate}|${e.rawTimestamp}`, e);
    }
    this.clockJournal = [...byKey.values()]
      .sort((a, b) => a.receivedAt - b.receivedAt)
      .slice(-CLOCK_JOURNAL_MAX);
  }

  private async load(): Promise<void> {
    // Journal d'horloge au démarrage : lecture stricte d'abord. Invalide
    // ou illisible, on tente la réparation (entrées valides réécrites,
    // original invalide conservé tel quel dans le stockage) et on le dit
    // dans le journal de diagnostic de session, visible en Diagnostic :
    // sans cet avertissement, des entrées écartées ou seulement en
    // mémoire passaient pour un journal normalement enregistré.
    const clockJournal = await loadClockJournalStrict();
    if (clockJournal.ok) {
      this.mergeDisplayedClockJournal(clockJournal.entries);
    } else {
      const repaired = await repairClockJournal();
      this.mergeDisplayedClockJournal(repaired.entries);
      this.deps.log('history.clock', repaired.ok
        ? 'AVERTISSEMENT démarrage : journal d’horloge invalide réparé, '
          + `${repaired.entries.length} entrée(s) valide(s) conservée(s), `
          + `${repaired.discarded ?? clockJournal.discarded} entrée(s) invalide(s) `
          + 'écartée(s) du journal actif, original invalide conservé tel quel '
          + 'dans le stockage local (non inclus dans les sauvegardes exportées)'
        : 'AVERTISSEMENT démarrage : journal d’horloge illisible ou invalide '
          + 'et réparation impossible (stockage indisponible) : '
          + `${repaired.entries.length} entrée(s) valide(s) affichée(s) pour `
          + 'cette session seulement, rien n’a été écrasé dans le stockage');
    }
    const result = await loadBleHistory(this.legacyStorage());
    this.store = result.store;
    this.state = {
      ...this.state,
      storageState: result.storageError ? 'error' : 'ready',
      storageError: result.storageError,
      message: result.migratedRows > 0 && !result.storageError
        ? `Historique migré vers IndexedDB : ${result.migratedRows} ligne(s) `
          + 'transférée(s) et vérifiée(s), ancien stockage local supprimé.'
        : this.retentionMessage(),
    };
    if (result.migratedRows > 0) {
      this.deps.log('history.storage',
        `migration localStorage → IndexedDB : ${result.migratedRows} ligne(s) vérifiée(s)`
        + `${result.legacyKept ? ', ancienne clé conservée (voir message)' : ', ancienne clé supprimée'}`);
    }
    if (result.storageError) this.deps.log('history.storage', result.storageError);
    this.deps.emit();
  }

  /** Avertissement de rétention selon le compte actuel, ou null. */
  private retentionMessage(): string | null {
    const count = this.store.rows.length;
    const level = historyRetentionLevel(count);
    if (level === 'full') {
      return `Plafond de conservation atteint : ${count} relevés (plafond `
        + `${HISTORY_MAX_ROWS}). Aucune suppression automatique : exporte un CSV `
        + 'ou une sauvegarde, puis efface manuellement si tu veux repartir de zéro.';
    }
    if (level === 'warning') {
      return `Historique presque plein : ${count} relevés sur ${HISTORY_MAX_ROWS} `
        + `(alerte dès ${HISTORY_WARN_ROWS}). Pense à exporter une sauvegarde ; `
        + 'aucune suppression automatique.';
    }
    return null;
  }

  /**
   * Persiste des lignes dans IndexedDB ; en cas d'échec, secours dans
   * l'ancien localStorage (fusionné au prochain lancement) et erreur
   * visible dans tous les cas. Retourne le texte à joindre au message.
   */
  private async persist(
    rows: HistoryRow[], header: string | null,
  ): Promise<{ ok: boolean; note: string }> {
    const saved: HistorySaveResult = await saveBleHistoryRows(rows, header);
    if (saved.ok) {
      // Ne lever que l'erreur d'une sauvegarde précédente : une erreur de
      // migration (ancienne copie conservée) doit rester visible.
      if (this.persistErrorActive) {
        this.persistErrorActive = false;
        this.state = { ...this.state, storageState: 'ready', storageError: null };
      }
      const retention = this.retentionMessage();
      return { ok: true, note: retention ? ` · ${retention}` : '' };
    }
    const fallback = writeLegacyHistory(this.store, this.legacyStorage());
    const message = `${saved.storageError} `
      + (fallback
        ? 'Copie de secours enregistrée dans l’ancien stockage local : elle sera '
          + 'fusionnée dans IndexedDB au prochain lancement. Exporte une sauvegarde par prudence.'
        : 'Secours local également impossible : ces lignes ne sont qu’en mémoire, '
          + 'exporte un CSV ou une sauvegarde avant de fermer l’application.');
    this.persistErrorActive = true;
    this.state = { ...this.state, storageState: 'error', storageError: message };
    this.deps.log('history.storage', message);
    return { ok: false, note: ` · ATTENTION stockage : ${message}` };
  }

  /**
   * Enregistre le lot de lignes reçues depuis le dernier lot (voir
   * persistedRows). N'utilise pas persist() : le store n'est pas encore
   * fusionné pendant le transfert, son secours localStorage écrirait
   * l'ancien historique. Un échec est visible et sera réessayé par la
   * sauvegarde finale, qui ré-upserte toutes les lignes reçues.
   */
  private queueIncrementalPersist(): void {
    const batch = this.rows.slice(this.persistedRows);
    if (batch.length === 0) return;
    this.persistedRows = this.rows.length;
    const header = this.store.header;
    this.incrementalPersist = this.incrementalPersist.then(async () => {
      let saved: HistorySaveResult;
      try {
        saved = await saveBleHistoryRows(batch, header);
      } catch (error) {
        saved = {
          ok: false, total: null, retention: 'ok',
          storageError: `Enregistrement intermédiaire échoué (${errorMessage(error)}).`,
        };
      }
      if (saved.ok) {
        if (this.persistErrorActive) {
          this.persistErrorActive = false;
          this.state = { ...this.state, storageState: 'ready', storageError: null };
          this.deps.emit();
        }
        return;
      }
      const message = `${saved.storageError} Enregistrement intermédiaire `
        + 'impossible : les lignes reçues restent en mémoire et seront '
        + 'réessayées en fin de transfert — ne ferme pas l’application.';
      this.persistErrorActive = true;
      this.state = { ...this.state, storageState: 'error', storageError: message };
      this.deps.log('history.storage', message);
      this.deps.emit();
    });
  }

  get active(): boolean { return this.assembler !== null; }

  /**
   * Vrai tant qu'un flood résiduel peut encore arriver : depuis la fin
   * anticipée jusqu'à `historyDrainSilenceMs` après le dernier fragment
   * résiduel (ou après la fin si aucun fragment ne suit). La session
   * suspend polling et watchdog pendant ce drainage ; les fragments
   * résiduels comptent comme trames valides (liaison vivante).
   *
   * Retour au comportement d'avant le build 132, décision Alexis
   * 15/12/2026 : drainage jusqu'au silence, sans reprise du polling
   * pendant le flood. La borne de 20 s du build 136 produisait des
   * « pas de réponse » en série (registres 3/6/7 muets, diagnostics
   * builds 137-141) : la VMI ne répond pas tant qu'elle vide son
   * tampon de 824 lignes. L'historique étant manuel et séparé de la
   * connexion, les mesures directes sont en pause, annoncées comme
   * telles, jusqu'à la fin du flood (quelques minutes).
   *
   * `historyDrainSafetyMs` est un plafond de sécurité, pas une borne
   * d'usage : il ne sert qu'à ne pas geler indéfiniment si le flood
   * ne s'arrête jamais. Passé ce délai anormal, le drainage cesse,
   * polling et watchdog reprennent, et l'état reste honnête tant que
   * des fragments récents arrivent sans réponse au polling.
   */
  drainingResidual(): boolean {
    if (!this.residualDraining || this.assembler) return false;
    const now = this.deps.now();
    const silenceSince = Math.max(this.residualFinishedAt, this.lastFrameAt);
    const silent = now - silenceSince >= this.deps.timeouts.historyDrainSilenceMs;
    const safetyDeadline = this.residualFinishedAt + this.deps.timeouts.historyDrainSafetyMs;
    const safety = now >= safetyDeadline;
    if (!silent && !safety) return true;
    this.residualDraining = false;
    if (this.residualLogged) {
      // Le message dit ce qui a réellement fermé le drainage, pas l'état
      // au moment du contrôle, qui peut être tardif (tick retardé, page
      // masquée) : un fragment arrivé à l'échéance du plafond ou après
      // prouve que le flood était encore actif quand le plafond a été
      // atteint, même si le silence est revenu depuis. À l'inverse, un
      // flood arrêté avant l'échéance reste « terminé », même contrôlé
      // après. Sans cette distinction, le ternaire silence/plafond
      // choisissait « terminé » dès que le contrôle arrivait après le
      // retour du silence (test instable constaté le 26/12/2026).
      const safetyHit = this.lastFrameAt >= safetyDeadline || (safety && !silent);
      this.deps.log('history', !safetyHit
        ? `flood résiduel terminé (${this.residualFragments} fragment(s) ignoré(s)) : reprise du polling`
        : `flood résiduel anormalement long : plafond de sécurité de drainage atteint `
          + `(${Math.round(this.deps.timeouts.historyDrainSafetyMs / 1000)} s, `
          + `${this.residualFragments} fragment(s) ignoré(s)) : reprise du polling et du watchdog, `
          + 'mesures directes toujours en pause tant que la VMI ne répond pas');
    }
    return false;
  }

  /** Flood résiduel encore actif après le plafond de sécurité. */
  residualFloodRecent(withinMs = 2_000): boolean {
    return !this.assembler && this.residualFragments > 0
      && this.deps.now() - this.lastFrameAt < withinMs;
  }

  /** Copie défensive : le snapshot n'expose plus le store vivant (audit). */
  snapshot(): HistorySnapshot {
    return { ...this.state, clockJournal: [...this.clockJournal], store: { ...this.store, rows: [...this.store.rows] } };
  }

  /** Trame historique décodée (valide ou non) reçue par la session. */
  handleHistoryFrame(
    decoded: Extract<VmiNotification, { kind: 'history' }>, byteLength: number,
  ): void {
    this.lastFrameAt = this.deps.now();
    if (!this.assembler) {
      this.residualFragments++;
      // La liaison est vivante, la VMI vide son tampon : ce n'est ni
      // un silence ni une panne, le watchdog ne doit pas couper pendant
      // le drainage jusqu'au silence. Après le plafond de sécurité, les
      // fragments continuent de prouver la liaison, mais le polling
      // repris peut rester sans réponse tant que le flood dure.
      this.deps.markValidFrame();
      if (this.residualDraining) {
        if (!this.residualLogged) {
          this.residualLogged = true;
          this.deps.log('history',
            'flood résiduel : la VMI continue d’émettre son tampon après la fin '
            + 'anticipée du transfert, polling suspendu jusqu’au silence (mesures directes en pause)');
        }
      }
      return;
    }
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
   * borne déjà connue CERTIFIÉE, inactivité 20 s ou annulation.
   * Session longue recommandée : ne pas déconnecter.
   *
   * Borne / segment (adapté de Vmi2 le 15/12/2026, sans copie aveugle) :
   * l'arrêt anticipé est armé dès qu'au moins 3 lignes locales
   * certifiées à date plausible peuvent former une borne, quel que
   * soit le nombre total de partielles. Le flood (ordre décroissant)
   * collecte les lignes nouvelles et partielles situées AVANT la
   * borne ; 3 certifiées plausibles consécutives ferment le segment,
   * certifié seulement s'il est propre (aucune lacune ni trame
   * invalide). Un segment lacunaire reste partiel et le transfert
   * suivant réessaie ce segment court, pas tout le tampon. Les
   * partielles situées SOUS la borne sont conservées, comptées et
   * étiquetées, mais ne bloquent plus la synchronisation : exiger une
   * traversée complète propre les rendait inatteignables (cas réel
   * 15/12/2026 : 803 certifiées, partielles 30 → 43, chaque traversée
   * lacunaire en ajoutait). Sans borne fiable (bootstrap, certifiées
   * trop éparses ou dates 2018 d'horloge fausse), traversée complète.
   * `full: true` (« Tout retélécharger ») désarme tout arrêt anticipé :
   * échappatoire manuelle pour tenter les anciennes partielles.
   */
  async download(options: { full?: boolean } = {}): Promise<void> {
    if (!this.deps.isConnected()) {
      this.deps.log('history', 'ignoré : non connecté');
      return;
    }
    if (this.assembler || this.starting || this.mutating) {
      this.deps.log('history', 'ignoré : transfert ou opération de données déjà en cours');
      return;
    }
    this.starting = true;
    try {
      // La borne d'arrêt anticipé exige l'historique local chargé/migré,
      // et une sauvegarde précédente terminée.
      await this.ready;
      await this.pendingPersist?.catch(() => undefined);
    } finally {
      this.starting = false;
    }
    if (!this.deps.isConnected() || this.assembler) return;
    const gen = this.deps.generation();
    this.rows = [];
    this.persistedRows = 0;
    this.clockJournalRecorded = false;
    this.baseline = baselineKeys(this.store);
    this.baselineCertified = new Set(
      this.store.rows.filter((r) => !r.partial).map((r) => r.key));
    this.fullDownload = options.full === true;
    this.partialOverlapLogged = false;
    this.knownStreak = 0;
    this.residualDraining = false;
    this.residualLogged = false;
    // Segment borné : l'arrêt est armé dès qu'une borne fiable peut
    // exister (≥ 3 certifiées à date plausible), indépendamment des
    // partielles totales. La borne elle-même exige 3 certifiées
    // plausibles CONSÉCUTIVES dans le flood (voir plus bas) : des
    // certifiées éparses ou datées 2018 ne ferment rien. Sans borne
    // possible (bootstrap), traversée complète.
    const partialCount = activePartialCount(this.store);
    const abandonedCount = abandonedPartialCount(this.store);
    const plausibleCertified = this.store.rows.filter((r) => !r.partial
      && r.timestamp >= Date.UTC(2020, 0, 1)
      && r.timestamp <= this.deps.now() + 2 * 86_400_000).length;
    this.earlyStopArmed = !this.fullDownload && plausibleCertified >= 3;
    if (this.fullDownload) {
      this.deps.log('history', 'tout retélécharger : aucun arrêt anticipé, relecture complète du tampon VMI');
    } else if (this.baseline.size > 0) {
      this.deps.log('history', `${this.baseline.size} ligne(s) déjà connue(s) localement`
        + ` (${this.baselineCertified.size} certifiée(s), ${partialCount} partielle(s)`
        + `${abandonedCount > 0 ? `, ${abandonedCount} abandonnée(s) conservée(s)` : ''}) : `
        + (this.earlyStopArmed
          ? 'arrêt dès la borne fiable (3 certifiées consécutives, dates plausibles) ; '
            + 'les partielles sous la borne sont conservées sans bloquer la synchronisation'
          : 'pas de borne fiable (moins de 3 certifiées à date plausible), traversée complète'));
    }
    this.state = {
      ...this.state,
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
      if (!this.clockJournalRecorded) {
        // Journal du décalage d'horloge : heure réelle de réception de
        // la première ligne du flood + horodatage brut. Aucune
        // correction appliquée, série consultable en Diagnostic.
        this.clockJournalRecorded = true;
        const counterText = (line.split(';')[11] ?? '').trim().replace(',', '.');
        const counter = counterText === '' ? Number.NaN : Number(counterText);
        const entry = makeClockJournalEntry(
          this.deps.now(), parsed.date, parsed.timestamp,
          // Compteur négatif ou illisible : null, jamais une entrée
          // que le validateur du journal rejetterait à la relecture.
          Number.isInteger(counter) && counter >= 0 ? counter : null);
        this.deps.log('history.clock',
          `première ligne reçue à ${new Date(entry.receivedAt).toLocaleTimeString('fr-FR')}, `
          + `date brute ${entry.rawDate} : écart d'heure du jour `
          + `${entry.timeOfDayAdvanceMinutes >= 0 ? '+' : ''}${entry.timeOfDayAdvanceMinutes} min `
          + '(journalisé, aucune correction appliquée)');
        void appendClockJournalEntry(entry).then((result) => {
          // Fusion avec le journal déjà affiché : si la lecture ou
          // l'écriture a échoué, l'écran garde les anciennes entrées
          // plus la nouvelle, et le journal dit qu'elle n'est pas
          // enregistrée durablement au lieu de la montrer sauvée.
          this.mergeDisplayedClockJournal(result.entries);
          if (result.repaired) {
            this.deps.log('history.clock',
              'journal d’horloge invalide réparé à l’ajout : entrées '
              + 'valides conservées, original invalide conservé tel quel '
              + 'dans le stockage local');
          }
          if (!result.ok) {
            this.deps.log('history.clock', result.discarded && result.entries.length === 0
              ? 'entrée du journal d’horloge invalide refusée avant '
                + 'écriture : rien n’a été écrit ni affiché comme enregistré'
              : 'journal d’horloge NON enregistré durablement '
                + '(lecture ou écriture IndexedDB échouée) : entrée '
                + 'visible cette session seulement, anciennes entrées '
                + 'conservées telles quelles dans le stockage');
          }
          this.deps.emit();
        }).catch(() => undefined);
      }
      this.armNoLine();
      // Date plausible uniquement : une date d'horloge fausse (< 2020,
      // reconstruite ensuite pour les analyses) ou future ne peut pas
      // servir de borne d'arrêt, même certifiée.
      const plausibleDate = parsed.timestamp >= Date.UTC(2020, 0, 1)
        && parsed.timestamp <= this.deps.now() + 2 * 86_400_000;
      if (this.earlyStopArmed && plausibleDate && this.baselineCertified.has(parsed.key)) {
        // Recouvrement certifié (ordre décroissant) : 3 lignes connues
        // complètes consécutives confirment qu'on a atteint les dates
        // déjà téléchargées sans lacune connue en dessous — arrêt rapide.
        this.knownStreak++;
        if (this.knownStreak >= 3) {
          const segmentClean = this.state.gaps === 0 && this.state.invalidFrames === 0;
          this.deps.log('history', `arrêt à la borne (${parsed.date}) : `
            + `${this.knownStreak} lignes certifiées consécutives déjà présentes localement, `
            + (segmentClean
              ? 'segment propre jusqu’à la borne, lignes du segment certifiées'
              : 'segment lacunaire, lignes du segment non certifiées, '
                + 'prochain transfert réessaiera ce segment court'));
          this.finish('borne déjà connue atteinte', segmentClean, true, false, true);
          return;
        }
      } else {
        this.knownStreak = 0;
        if (!this.fullDownload && this.baseline.has(parsed.key)
          && !this.baselineCertified.has(parsed.key)
          && !this.partialOverlapLogged) {
          // Ligne connue mais partielle, avant la borne : collectée
          // dans le segment, certifiée si le segment jusqu'à la borne
          // est propre ; sans borne, la traversée complète la couvre.
          this.partialOverlapLogged = true;
          this.deps.log('history', `ligne déjà connue mais partielle (${parsed.date}) : `
            + 'collectée dans le segment, certification si le segment est propre');
        }
      }
      this.rows.push({ ...parsed, partial: true });
      if (this.rows.length - this.persistedRows >= INCREMENTAL_PERSIST_EVERY) {
        this.queueIncrementalPersist();
      }
      if (this.state.announced !== null && this.state.receivedRows >= this.state.announced) {
        const clean = this.state.gaps === 0 && this.state.invalidFrames === 0;
        this.finish('compteur annoncé atteint', clean, false, clean);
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
    // le silence avant la séquence 0x2C/0x20/0x22, avec le même plafond
    // de sécurité qu'après un transfert : passé ce délai anormal, on
    // renonce plutôt que de démarrer par-dessus le flood.
    if (this.residualFragments > 0 || this.deps.now() - this.lastFrameAt < this.deps.timeouts.historyDrainSilenceMs) {
      this.deps.log('history', `drainage du flood précédent (${this.residualFragments} fragment(s) résiduel(s)) : attente de silence…`);
      const drainStart = this.deps.now();
      while (gen === this.deps.generation() && this.assembler
        && this.deps.now() - this.lastFrameAt < this.deps.timeouts.historyDrainSilenceMs
        && this.deps.now() - drainStart < this.deps.timeouts.historyDrainSafetyMs) {
        await sleep(50);
      }
      if (this.deps.now() - this.lastFrameAt < this.deps.timeouts.historyDrainSilenceMs) {
        if (gen === this.deps.generation() && this.assembler) {
          this.deps.log('history', 'flood précédent toujours actif au plafond de sécurité : '
            + 'transfert renoncé, réessaie quand la VMI se sera tue');
          this.finish('flood précédent toujours actif, transfert renoncé', false, true);
        }
        return;
      }
      this.deps.log('history', 'silence obtenu, démarrage du transfert');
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
      this.finish(`erreur : ${errorMessage(e)}`, false, true);
    }
  }

  /**
   * Efface l'historique BLE local (confirmation côté UI). IndexedDB
   * d'abord, ancienne clé ensuite, affichage vidé seulement si les deux
   * ont réussi : un échec laisse les lignes visibles et signalées
   * (jamais d'effacement fantôme, jamais de résurrection silencieuse).
   */
  async clear(): Promise<boolean> {
    if (this.mutating) return false;
    this.mutating = true;
    try {
    await this.ready;
    await this.pendingPersist?.catch(() => undefined);
    if (this.assembler || this.starting) {
      const message = 'Effacement refusé pendant un transfert d’historique : '
        + 'termine ou annule le transfert d’abord.';
      this.state = { ...this.state, storageError: message };
      this.deps.log('history.storage', message);
      this.deps.emit();
      return false;
    }
    const cleared = await clearBleHistory();
    if (!cleared.ok) {
      this.state = {
        ...this.state, storageState: 'error', storageError: cleared.storageError,
      };
      this.deps.log('history.storage', cleared.storageError ?? 'effacement échoué');
      this.deps.emit();
      return false;
    }
    const legacy = this.legacyStorage();
    if (readLegacyHistory(legacy).present && !removeLegacyHistory(legacy)) {
      // IndexedDB est vide mais l'ancienne copie subsiste : elle serait
      // re-migrée au prochain lancement. Le dire, garder l'affichage.
      const message = 'Historique IndexedDB effacé, mais l’ancien stockage local '
        + 'n’a pas pu être supprimé : ses lignes peuvent réapparaître au prochain '
        + 'lancement. Réessaie l’effacement.';
      this.state = { ...this.state, storageState: 'error', storageError: message };
      this.deps.log('history.storage', message);
      this.deps.emit();
      return false;
    }
    this.store = { header: null, rows: [] };
    this.persistErrorActive = false;
    this.state = {
      ...this.state, storageState: 'ready', storageError: null,
      message: 'Historique BLE local effacé.',
    };
    this.deps.log('history', 'historique local effacé par l’utilisateur');
    this.deps.emit();
    return true;
    } finally { this.mutating = false; }
  }

  /** Restaure des lignes d'historique depuis une sauvegarde (fusion dédupliquée). */
  async restoreLines(
    lines: (string | { line: string; partial: boolean; abandoned?: boolean })[],
    header: string | null,
  ): Promise<HistoryRestoreResult> {
    if (this.assembler || this.starting || this.mutating) {
      const refused = 'Restauration historique refusée pendant un transfert '
        + 'ou une autre opération de données.';
      this.deps.log('history.storage', refused);
      return { added: 0, saved: false, rejected: 0, refused };
    }
    this.mutating = true;
    try {
      await this.ready;
      await this.pendingPersist?.catch(() => undefined);
      if (this.assembler || this.starting) {
        const refused = 'Restauration historique refusée : un transfert a démarré.';
        return { added: 0, saved: false, rejected: 0, refused };
      }
      let rejected = 0;
      const rows = lines.flatMap((item) => {
        const parsed = parseHistoryRow(typeof item === 'string' ? item : item.line);
        if (!parsed) { rejected++; return []; }
        return [{
          ...parsed,
          partial: typeof item === 'string' ? true : item.partial,
          ...(typeof item !== 'string' && item.partial && item.abandoned
            ? { abandoned: true } : {}),
        }];
      });
      const headerToSave = header && !this.store.header ? header : null;
      if (headerToSave) this.store.header = headerToSave;
      const added = mergeHistoryRows(this.store, rows);
      const persisted = await this.persist(rows, headerToSave);
      this.deps.log('history',
        `restauration sauvegarde : ${added} ligne(s) ajoutée(s), `
        + `${rejected} rejetée(s)${persisted.note}`);
      this.deps.emit();
      return { added, saved: persisted.ok, rejected };
    } finally { this.mutating = false; }
  }

  /** Fusionne le journal d'horloge restauré et rafraîchit le snapshot. */
  async mergeRestoredClockJournal(
    entries: readonly ClockJournalEntry[],
  ): Promise<boolean> {
    // Attendre le chargement initial : sinon sa fin tardive pourrait
    // recouvrir à l'écran le journal restauré déjà fusionné.
    await this.ready;
    const merged = await mergeClockJournal(entries);
    // Même fusion d'affichage qu'à l'ajout : un échec de lecture ne
    // doit pas faire disparaître de l'écran le journal déjà connu.
    this.mergeDisplayedClockJournal(merged.entries);
    if (merged.repaired || merged.discarded) {
      this.deps.log('history.clock',
        'fusion du journal d’horloge restauré : '
        + `${merged.discarded ?? 0} entrée(s) invalide(s) écartée(s) avant écriture`
        + (merged.repaired
          ? ', journal local invalide réparé, original conservé tel quel '
            + 'dans le stockage local'
          : ''));
    }
    if (!merged.ok) {
      this.deps.log('history.clock',
        'journal d’horloge restauré NON enregistré durablement : '
        + 'entrées visibles cette session seulement');
    }
    this.deps.emit();
    return merged.ok;
  }

  /** Annulation manuelle : la VMI peut continuer d'émettre, on ignore. */
  cancel(): void {
    if (!this.assembler) return;
    this.deps.log('history', 'annulation demandée par l’utilisateur');
    this.finish('annulé', false, true);
    this.state = { ...this.state, status: 'cancelled' };
    this.deps.emit();
  }

  /**
   * Fin de flood propre : le flux s'est arrêté de lui-même (silence),
   * sans aucune lacune de séquence, liaison toujours vivante, au moins
   * une ligne reçue. Le compteur annoncé ne peut pas être le seul
   * critère de complétude : c'est la taille du tampon VMI (824), pas
   * le nombre de lignes occupées (800 constatées) — exiger
   * received >= announced laisserait toutes les lignes partielles.
   * Un flood contigu en
   * séquences qui se tait liaison vivante est donc certifié ; une
   * coupure (déconnexion/annulation) ou des lacunes ne le sont jamais.
   * Risque résiduel assumé : une VMI qui se figerait en plein flood
   * > 20 s sans couper la liaison certifierait un transfert tronqué —
   * le bouton « Tout retélécharger » est l'échappatoire.
   */
  private cleanFloodEnd(): boolean {
    return this.state.gaps === 0 && this.state.invalidFrames === 0
      && this.state.receivedRows > 0 && this.deps.isConnected();
  }

  private armInactivity(): void {
    if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
    this.inactivityTimer = setTimeout(() => {
      this.finish(
        `inactivité ${Math.round(this.deps.timeouts.historyInactivityMs / 1000)} s sans fragment`,
        this.cleanFloodEnd(), false, this.cleanFloodEnd());
    }, this.deps.timeouts.historyInactivityMs);
  }

  private armNoLine(): void {
    if (!this.assembler) return;
    if (this.noLineTimer) clearTimeout(this.noLineTimer);
    this.noLineTimer = setTimeout(() => {
      this.deps.log('history', `aucune nouvelle ligne utile depuis ${Math.round(this.deps.timeouts.historyNoLineMs / 1000)} s`
        + ` (${this.state.receivedRows}${this.state.announced !== null ? `/${this.state.announced}` : ''}) : fin du transfert, lignes conservées`);
      // Même certification qu'en inactivité si le flood s'est tu proprement
      // (un flot de trames invalides a gaps > 0 : jamais certifié).
      this.finish('aucune nouvelle ligne utile', this.cleanFloodEnd(), true, this.cleanFloodEnd());
    }, this.deps.timeouts.historyNoLineMs);
  }

  private armMax(): void {
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.maxTimer = setTimeout(() => {
      this.deps.log('history', `durée maximale de transfert atteinte (${Math.round(this.deps.timeouts.historyMaxMs / 60_000)} min) : fin, lignes conservées`);
      this.finish('durée maximale atteinte', false, true);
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
      this.finish('aucune ligne assemblée (en-tête manqué ?)', false, true);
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


  private finish(
    reason: string, certified: boolean, floodMayContinue = false,
    completeTraversal = false, boundaryStop = false,
  ): void {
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
    // Traversée complète propre : une partielle préexistante non reçue
    // n'est plus dans le tampon (il a tourné), elle ne se certifiera
    // jamais. On la marque abandonnée — conservée en local, affichée.
    // Jamais après un
    // arrêt anticipé/annulation/lacune : l'absence n'y prouve rien.
    const abandonedNow = completeTraversal && certified
      ? abandonAbsentPartials(this.store, new Set(rows.map((r) => r.key)))
      : [];
    if (abandonedNow.length > 0) {
      this.deps.log('history',
        `${abandonedNow.length} ligne(s) partielle(s) absente(s) de cette traversée `
        + 'complète propre : plus dans le tampon VMI, marquée(s) abandonnée(s), '
        + 'conservée(s) en local');
    }
    // Le compteur annoncé est la taille du tampon VMI (824), pas un
    // nombre de lignes à recevoir : ne jamais afficher la différence
    // comme des « lignes non reçues » (cas réel 14/12/2026 : arrêt
    // anticipé à 6 lignes, message « ~818 non reçues » trompeur).
    const remainingPartials = activePartialCount(this.store);
    const baseMessage = `Terminé (${reason}) : ${this.state.receivedRows} lignes reçues, `
      + `${added} nouvelles, ${this.store.rows.length} au total en local`
      + `${stats.gaps > 0 ? ` · ${stats.gaps} incident(s) de réception` : ''}`
      + `${boundaryStop && certified ? ' · segment jusqu’à la borne certifié' : ''}`
      + `${boundaryStop && !certified
        ? ' · segment lacunaire non certifié, prochain transfert réessaiera ce segment court' : ''}`
      + `${boundaryStop && certified && remainingPartials > 0
        ? ` · ${remainingPartials} partielle(s) ancienne(s) conservée(s) sous la borne, `
          + 'sans bloquer la synchronisation (« Tout retélécharger » pour tenter leur récupération)' : ''}`
      + `${abandonedNow.length > 0
        ? ` · ${abandonedNow.length} partielle(s) abandonnée(s) (plus dans le tampon, conservée(s) en local)` : ''}`
      + `${this.state.announced !== null
        ? ` · tampon VMI annoncé : ${this.state.announced} emplacements` : ''}`;
    // Fin anticipée liaison vivante : la VMI continue son flood, la
    // session doit drainer avant de reprendre le polling.
    this.residualDraining = floodMayContinue && this.deps.isConnected();
    this.residualFinishedAt = this.deps.now();
    this.residualLogged = false;
    this.state = {
      ...this.state,
      status: reason === 'annulé' ? 'cancelled' : 'done',
      newRows: added,
      fragments: stats.fragmentsAccepted,
      gaps: stats.gaps,
      invalidFrames: stats.invalidFrames,
      message: `${baseMessage} · enregistrement local en cours…`,
    };
    // Reprise de session après transfert (constat 13/12/2026) : le watchdog
    // ne doit pas compter le temps du transfert, l'écran reste maintenu tant
    // que la session vit, et le polling repart immédiatement. Elle n'attend
    // pas la sauvegarde IndexedDB, qui ne bloque pas le polling.
    this.deps.markValidFrame();
    if (this.deps.isConnected()) {
      this.deps.acquireWakeLock();
      this.deps.onTransferFinished();
    } else {
      this.deps.releaseWakeLock();
    }
    this.deps.emit();
    // Sauvegarde asynchrone (upsert des seules lignes reçues + en-tête) :
    // le message final et la résolution de download() attendent son issue,
    // pour ne jamais annoncer « terminé » avant de savoir si c'est stocké.
    // Elle attend d'abord la chaîne incrémentale : pendingPersist couvre
    // donc aussi les lots intermédiaires, ce que clear()/download()/
    // restoreLines() attendent déjà (pas de résurrection après effacement).
    const persisting = this.incrementalPersist
      .catch(() => undefined)
      .then(() => this.persist([...rows, ...abandonedNow], this.store.header));
    this.pendingPersist = persisting;
    void persisting.then(({ note }) => {
      if (this.pendingPersist === persisting) this.pendingPersist = null;
      this.state = { ...this.state, message: `${baseMessage}${note}.` };
      this.deps.log('history.finish', this.state.message ?? reason);
      const finish = this.finishResolve;
      this.finishResolve = null;
      finish?.(reason);
      this.deps.emit();
    });
  }
}
