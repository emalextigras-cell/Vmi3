/**
 * Canal de commande sérialisé — file d'attente pour les écritures GATT
 * vers la VMI (constat de l'audit complet 2026-12-13 : à construire
 * AVANT toute commande manuelle).
 *
 * Pourquoi : aujourd'hui, `writeAndWait` / `writeFrameAndWait` de
 * session.ts écrivent dès qu'on les appelle. Le polling, la mise à
 * l'heure et la séquence historique ne se croisent que grâce à des
 * gardes dispersées (drapeau `polling`, suspension pendant le transfert,
 * attente active « while (this.polling) » avant l'historique). Deux
 * écritures concurrentes seraient en outre ambiguës : les waiters de
 * session.ts sont indexés par type de notification, une seconde demande
 * du même type écraserait l'attente de la première. Ce canal remplace
 * ces gardes par une seule règle : une demande à la fois, les autres
 * attendent leur tour.
 *
 * Unité sérialisée : la demande entière, c'est-à-dire écriture +
 * attente de la réponse, pas seulement le `writeValue`. La fonction
 * d'exécution est injectée par l'appelant ; ce module ne connaît ni le
 * protocole VMI, ni React, ni les caractéristiques GATT.
 *
 * Politiques :
 * - Priorité décroissante, FIFO à priorité égale. Aucune préemption :
 *   une écriture déjà émise ne peut pas être interrompue, une demande
 *   prioritaire attend la fin de celle en cours, mais passe devant
 *   toutes celles en attente. La priorité ne vaut que pour les demandes
 *   déjà en file : une séquence en plusieurs étapes (historique) doit
 *   soit rester protégée par la suspension du polling, soit être
 *   enfilée comme une seule demande, sinon un polling en attente peut
 *   s'intercaler entre deux étapes.
 * - `replaceKey` : au plus une demande en attente par clé. Une nouvelle
 *   demande remplace celle en attente de même clé (rejetée en
 *   CommandSupersededError, jamais exécutée) — pensé pour le polling,
 *   dont une lecture en attente devenue redondante n'a aucune valeur.
 *   Une demande en cours n'est jamais remplacée.
 * - Timeout d'exécution (`timeoutMs`, défaut du canal sinon) et budget
 *   d'attente optionnel (`maxWaitMs`) : dépassé en attente, la demande
 *   est retirée sans être exécutée ; dépassé en exécution, l'appelant
 *   est rejeté en CommandTimeoutError et le signal passé à `execute`
 *   est avorté, MAIS le canal reste occupé jusqu'à ce que la fonction
 *   d'exécution se termine réellement. Une promesse GATT pendante
 *   bloque déjà la file de Chrome ; libérer le canal par-dessus
 *   réintroduirait exactement les écritures concurrentes qu'on élimine.
 *   Dimensionner `timeoutMs` pour couvrir les timeouts internes de
 *   l'exécution (écriture + réponse) avec marge.
 * - Annulation (`signal`) : en attente, la demande est retirée sans
 *   être exécutée ; en exécution, l'appelant est rejeté en
 *   CommandCancelledError (name 'AbortError'), le signal d'exécution
 *   est avorté, et le canal reste occupé jusqu'à terminaison réelle,
 *   comme pour un timeout. L'annulation est coopérative : elle ne peut
 *   pas rappeler une écriture GATT déjà émise.
 * - Erreurs : propagées telles quelles à l'appelant de la demande
 *   concernée, sans casser la file ; la demande suivante démarre.
 *   Un jet synchrone de `execute` vaut un rejet.
 * - État observable : `snapshot()` / `subscribe()` (en cours, en
 *   attente dans l'ordre d'exécution, compteurs d'issues) et événements
 *   `onEvent` pour le journal de diagnostic de la session. Les erreurs
 *   des écouteurs sont ignorées : un diagnostic ne doit pas casser la
 *   file.
 *
 * Garde-fous d'intégration :
 * - UN canal par session, conservé d'une connexion à l'autre. Le
 *   recréer à chaque connexion laisserait une exécution pendante de
 *   l'ancien canal courir en parallèle du nouveau.
 * - À la déconnexion, appeler `cancelWaiting()` : une demande en
 *   attente ne doit pas s'exécuter sur la connexion suivante.
 * - `execute` ne doit jamais attendre une autre demande du même canal
 *   (interblocage : le canal est tenu par la demande en cours).
 *   Enfiler les étapes d'une séquence l'une après l'autre, de
 *   l'extérieur, comme le fait déjà la séquence historique.
 * - Si le canal est libre, `execute` démarre de façon synchrone
 *   pendant `enqueue` (même comportement que les écritures actuelles).
 *
 * Futur — commande manuelle (hors périmètre aujourd'hui, aucune n'est
 * ajoutée ici) : elle s'insérera comme une demande prioritaire, sans
 * toucher au polling ni à l'historique, par exemple :
 *
 *   await channel.enqueue({
 *     label: 'manual.<commande>',
 *     priority: COMMAND_PRIORITY.manual,
 *     timeoutMs: timeouts.writeMs + timeouts.responseMs,
 *     signal, // annulation depuis l'interface
 *     execute: () => writeFrameAndWait(frame, kind, timeouts.responseMs),
 *   });
 *
 * Elle attendra la fin de l'écriture en cours (jamais de préemption),
 * passera devant le polling et l'historique en attente, et son erreur
 * ou son timeout ne perturbera pas les demandes suivantes.
 */
import { StepTimeout, errorName } from './session-helpers';

/**
 * Priorités usuelles, croissantes. Valeurs espacées pour pouvoir
 * insérer un niveau intermédiaire sans renuméroter. `manual` est
 * réservé à la future commande manuelle : rien ne l'utilise encore.
 */
export const COMMAND_PRIORITY = {
  poll: 0,
  clock: 10,
  history: 20,
  manual: 30,
} as const;

/** Phase pendant laquelle un timeout a expiré. */
export type CommandTimeoutPhase = 'attente' | 'exécution';

/**
 * Timeout d'une demande du canal. Hérite de StepTimeout (name
 * 'TimeoutError', comme `withTimeout`) pour rester reconnaissable par
 * le code existant ; `phase` distingue l'attente en file (demande
 * jamais exécutée) de l'exécution (appelant rejeté, canal encore tenu
 * jusqu'à terminaison réelle de la fonction d'exécution).
 */
export class CommandTimeoutError extends StepTimeout {
  constructor(
    readonly label: string,
    readonly phase: CommandTimeoutPhase,
    readonly timeoutMs: number,
  ) {
    super(`commande ${label} (${phase})`, timeoutMs);
  }
}

/** Annulation d'une demande (AbortSignal ou `cancelWaiting`). */
export class CommandCancelledError extends Error {
  constructor(
    readonly label: string,
    cause?: unknown,
    detail?: string,
  ) {
    super(
      `Commande ${label} annulée${detail ? ` : ${detail}` : ' avant achèvement'}.`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'AbortError';
  }
}

/** Demande en attente remplacée par une plus récente de même clé. */
export class CommandSupersededError extends Error {
  constructor(
    readonly label: string,
    readonly replaceKey: string,
  ) {
    super(`Commande ${label} remplacée par une demande plus récente `
      + `(clé ${replaceKey}) avant son exécution.`);
    this.name = 'CommandSupersededError';
  }
}

export interface CommandRequest<T> {
  /** Nom de diagnostic, aligné sur les étapes de session.ts ('poll.state', 'history.count'…). */
  label: string;
  /**
   * Travail sérialisé (typiquement écriture + attente de réponse).
   * Le signal est avorté si l'appelant annule ou si le timeout
   * d'exécution expire ; l'ignorer est permis, le canal attendra
   * quand même la terminaison réelle avant la demande suivante.
   */
  execute: (signal: AbortSignal) => Promise<T> | T;
  /** Plus grand = plus tôt. Défaut 0 (COMMAND_PRIORITY.poll). FIFO à égalité. */
  priority?: number;
  /**
   * Clé de remplacement : une demande en attente de même clé est
   * remplacée par celle-ci (voir en-tête du module).
   */
  replaceKey?: string;
  /**
   * Budget d'exécution une fois la demande démarrée. Défaut : celui du
   * canal. `Infinity` désactive le timeout (déconseillé sur GATT :
   * l'appelant peut attendre indéfiniment).
   */
  timeoutMs?: number;
  /**
   * Budget d'attente en file, optionnel : expiré, la demande est
   * retirée sans être exécutée (CommandTimeoutError, phase 'attente').
   * Sans valeur, l'attente est illimitée.
   */
  maxWaitMs?: number;
  /** Annulation par l'appelant (voir en-tête du module). */
  signal?: AbortSignal;
}

/** Vue diagnostic d'une demande (copie, jamais l'objet interne). */
export interface CommandInfo {
  id: number;
  label: string;
  priority: number;
  replaceKey: string | null;
  enqueuedAt: number;
  startedAt: number | null;
  /**
   * Appelant déjà rejeté (timeout ou annulation) alors que l'exécution
   * court encore : le canal reste occupé jusqu'à sa terminaison.
   */
  abandonedByCaller: boolean;
}

/** Issues des appelants, mutuellement exclusives. */
export interface CommandChannelCounters {
  succeeded: number;
  failed: number;
  timedOut: number;
  cancelled: number;
  superseded: number;
}

export interface CommandChannelSnapshot {
  running: CommandInfo | null;
  /** En attente, dans l'ordre d'exécution prévu. */
  waiting: CommandInfo[];
  counters: CommandChannelCounters;
}

export type CommandChannelEventType =
  | 'enqueued' | 'started' | 'succeeded' | 'failed'
  | 'timeout' | 'wait-timeout' | 'cancelled' | 'superseded'
  | 'late-settled';

export interface CommandChannelEvent {
  type: CommandChannelEventType;
  id: number;
  label: string;
  priority: number;
  at: number;
  /**
   * Durée d'exécution pour les événements terminaux d'une demande
   * démarrée, durée d'attente pour ceux d'une demande jamais démarrée,
   * null pour 'enqueued' / 'started'. 'late-settled' signale la fin
   * réelle d'une exécution dont l'appelant avait déjà été rejeté
   * (timeout/annulation) : c'est là que le canal se libère.
   */
  durationMs: number | null;
  errorName: string | null;
}

export interface CommandChannelOptions {
  /** Horloge injectable (diagnostic et tests), Date.now par défaut. */
  now?: () => number;
  /**
   * Timeout d'exécution par défaut, quand la demande n'en donne pas.
   * Défaut 15 s : couvre écriture (5 s) + réponse (5 s) actuelles avec
   * marge. `Infinity` désactive le timeout par défaut.
   */
  defaultTimeoutMs?: number;
  /** Journal de diagnostic (ex. session.log) ; ses erreurs sont ignorées. */
  onEvent?: (event: CommandChannelEvent) => void;
}

interface InternalRequest {
  id: number;
  label: string;
  priority: number;
  replaceKey: string | null;
  execute: (signal: AbortSignal) => Promise<unknown> | unknown;
  timeoutMs: number;
  maxWaitMs: number;
  enqueuedAt: number;
  startedAt: number | null;
  controller: AbortController;
  externalSignal: AbortSignal | null;
  onExternalAbort: (() => void) | null;
  waitTimer: ReturnType<typeof setTimeout> | null;
  execTimer: ReturnType<typeof setTimeout> | null;
  callerSettled: boolean;
  abandonedByCaller: boolean;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

function checkDuration(name: string, value: number): number {
  if (!(value > 0)) {
    throw new TypeError(`${name} doit être un nombre de millisecondes > 0 (ou Infinity), reçu : ${value}.`);
  }
  return value;
}

export class CommandChannel {
  private readonly now: () => number;
  private readonly defaultTimeoutMs: number;
  private readonly onEvent: ((event: CommandChannelEvent) => void) | undefined;
  private readonly listeners = new Set<(snapshot: CommandChannelSnapshot) => void>();
  /** En attente, triée par priorité décroissante puis FIFO. */
  private waiting: InternalRequest[] = [];
  private running: InternalRequest | null = null;
  private nextId = 1;
  private counters: CommandChannelCounters = {
    succeeded: 0, failed: 0, timedOut: 0, cancelled: 0, superseded: 0,
  };

  constructor(options: CommandChannelOptions = {}) {
    this.now = options.now ?? Date.now;
    this.defaultTimeoutMs = checkDuration(
      'defaultTimeoutMs', options.defaultTimeoutMs ?? 15_000);
    this.onEvent = options.onEvent;
  }

  /** Une demande est en cours d'exécution (canal occupé). */
  get busy(): boolean {
    return this.running !== null;
  }

  get waitingCount(): number {
    return this.waiting.length;
  }

  snapshot(): CommandChannelSnapshot {
    return {
      running: this.running ? this.info(this.running) : null,
      waiting: this.waiting.map((req) => this.info(req)),
      counters: { ...this.counters },
    };
  }

  /**
   * Observe l'état du canal. L'écouteur est appelé immédiatement avec
   * l'état courant (comme VmiBleSession.subscribe), puis à chaque
   * changement. Retourne la fonction de désabonnement.
   */
  subscribe(listener: (snapshot: CommandChannelSnapshot) => void): () => void {
    this.listeners.add(listener);
    try {
      listener(this.snapshot());
    } catch { /* un écouteur de diagnostic ne casse pas la file */ }
    return () => this.listeners.delete(listener);
  }

  /**
   * Enfile une demande et retourne son résultat. Rejette avec l'erreur
   * de `execute`, CommandTimeoutError, CommandCancelledError ou
   * CommandSupersededError selon l'issue. Une demande invalide (label
   * vide, durée ≤ 0, priorité non finie) lève TypeError immédiatement :
   * c'est une erreur de programmation, pas un échec de commande.
   */
  enqueue<T>(request: CommandRequest<T>): Promise<T> {
    if (!request.label || request.label.trim() === '') {
      throw new TypeError('label de commande vide : chaque demande doit être nommée pour le diagnostic.');
    }
    if (typeof request.execute !== 'function') {
      throw new TypeError(`execute de la commande ${request.label} n'est pas une fonction.`);
    }
    const priority = request.priority ?? COMMAND_PRIORITY.poll;
    if (!Number.isFinite(priority)) {
      throw new TypeError(`priority de la commande ${request.label} doit être finie, reçu : ${priority}.`);
    }
    const timeoutMs = checkDuration('timeoutMs', request.timeoutMs ?? this.defaultTimeoutMs);
    const maxWaitMs = request.maxWaitMs === undefined
      ? Number.POSITIVE_INFINITY
      : checkDuration('maxWaitMs', request.maxWaitMs);

    return new Promise<T>((resolve, reject) => {
      const req: InternalRequest = {
        id: this.nextId++,
        label: request.label,
        priority,
        replaceKey: request.replaceKey ?? null,
        execute: request.execute as (signal: AbortSignal) => Promise<unknown> | unknown,
        timeoutMs,
        maxWaitMs,
        enqueuedAt: this.now(),
        startedAt: null,
        controller: new AbortController(),
        externalSignal: request.signal ?? null,
        onExternalAbort: null,
        waitTimer: null,
        execTimer: null,
        callerSettled: false,
        abandonedByCaller: false,
        resolve: resolve as (value: unknown) => void,
        reject,
      };

      // Déjà annulée avant même l'entrée en file : rejet immédiat, et
      // surtout pas de remplacement d'une demande en attente de même
      // clé par une demande morte-née.
      if (req.externalSignal?.aborted) {
        req.callerSettled = true;
        this.counters.cancelled++;
        const error = new CommandCancelledError(req.label, req.externalSignal.reason);
        this.emit('cancelled', req, error);
        req.reject(error);
        return;
      }
      if (req.externalSignal) {
        req.onExternalAbort = () => this.onExternalAbort(req);
        req.externalSignal.addEventListener('abort', req.onExternalAbort, { once: true });
      }

      if (req.replaceKey !== null) this.supersedeWaiting(req.replaceKey);

      // Insertion triée : devant la première priorité strictement
      // inférieure, donc FIFO à priorité égale.
      const at = this.waiting.findIndex((other) => other.priority < req.priority);
      if (at === -1) this.waiting.push(req);
      else this.waiting.splice(at, 0, req);

      if (Number.isFinite(req.maxWaitMs)) {
        req.waitTimer = setTimeout(() => this.onWaitTimeout(req), req.maxWaitMs);
      }
      this.emit('enqueued', req);
      this.pump();
    });
  }

  /**
   * Rejette toutes les demandes en attente (CommandCancelledError),
   * sans toucher à celle en cours : une écriture émise ne se rappelle
   * pas. À appeler à la déconnexion pour qu'aucune demande ne
   * s'exécute sur la connexion suivante. Le canal reste utilisable.
   * Retourne le nombre de demandes annulées.
   */
  cancelWaiting(detail?: string): number {
    const pending = this.waiting;
    this.waiting = [];
    for (const req of pending) {
      this.clearWaitTimer(req);
      this.detachExternalAbort(req);
      if (req.callerSettled) continue;
      req.callerSettled = true;
      this.counters.cancelled++;
      const error = new CommandCancelledError(req.label, undefined, detail);
      req.controller.abort(error);
      this.emit('cancelled', req, error);
      req.reject(error);
    }
    return pending.length;
  }

  private info(req: InternalRequest): CommandInfo {
    return {
      id: req.id,
      label: req.label,
      priority: req.priority,
      replaceKey: req.replaceKey,
      enqueuedAt: req.enqueuedAt,
      startedAt: req.startedAt,
      abandonedByCaller: req.abandonedByCaller,
    };
  }

  private emit(type: CommandChannelEventType, req: InternalRequest, error?: unknown): void {
    const terminal = type !== 'enqueued' && type !== 'started';
    const event: CommandChannelEvent = {
      type,
      id: req.id,
      label: req.label,
      priority: req.priority,
      at: this.now(),
      durationMs: terminal ? this.now() - (req.startedAt ?? req.enqueuedAt) : null,
      errorName: error !== undefined ? errorName(error) : null,
    };
    try {
      this.onEvent?.(event);
    } catch { /* un écouteur de diagnostic ne casse pas la file */ }
    if (this.listeners.size > 0) {
      const snapshot = this.snapshot();
      for (const listener of [...this.listeners]) {
        try {
          listener(snapshot);
        } catch { /* idem */ }
      }
    }
  }

  /** Remplace la demande en attente de cette clé, s'il y en a une. */
  private supersedeWaiting(replaceKey: string): void {
    const at = this.waiting.findIndex((other) => other.replaceKey === replaceKey);
    if (at === -1) return;
    const [old] = this.waiting.splice(at, 1);
    if (!old || old.callerSettled) return;
    this.clearWaitTimer(old);
    this.detachExternalAbort(old);
    old.callerSettled = true;
    this.counters.superseded++;
    const error = new CommandSupersededError(old.label, replaceKey);
    old.controller.abort(error);
    this.emit('superseded', old, error);
    old.reject(error);
  }

  private pump(): void {
    if (this.running) return;
    const req = this.waiting.shift();
    if (req) this.start(req);
  }

  private start(req: InternalRequest): void {
    this.running = req;
    req.startedAt = this.now();
    this.clearWaitTimer(req);
    this.emit('started', req);
    // Un écouteur a pu annuler la demande pendant l'émission 'started'
    // (abort du signal externe) : ne pas exécuter une demande abandonnée.
    if (req.abandonedByCaller) {
      this.running = null;
      this.detachExternalAbort(req);
      this.emit('late-settled', req);
      this.pump();
      return;
    }
    if (Number.isFinite(req.timeoutMs)) {
      req.execTimer = setTimeout(() => this.onExecTimeout(req), req.timeoutMs);
    }
    let result: Promise<unknown> | unknown;
    try {
      result = req.execute(req.controller.signal);
    } catch (e) {
      this.finishExecution(req, false, e);
      return;
    }
    Promise.resolve(result).then(
      (value) => this.finishExecution(req, true, value),
      (error: unknown) => this.finishExecution(req, false, error),
    );
  }

  /** Terminaison réelle de l'exécution : c'est ici que le canal se libère. */
  private finishExecution(req: InternalRequest, ok: boolean, value: unknown): void {
    if (this.running !== req) return;
    this.running = null;
    if (req.execTimer) {
      clearTimeout(req.execTimer);
      req.execTimer = null;
    }
    this.detachExternalAbort(req);
    if (req.callerSettled) {
      // Appelant déjà rejeté (timeout/annulation) : on journalise la
      // libération tardive, sans double comptage d'issue.
      this.emit('late-settled', req, ok ? undefined : value);
    } else {
      req.callerSettled = true;
      if (ok) {
        this.counters.succeeded++;
        this.emit('succeeded', req);
        req.resolve(value);
      } else {
        this.counters.failed++;
        this.emit('failed', req, value);
        req.reject(value);
      }
    }
    this.pump();
  }

  /**
   * Rejette l'appelant d'une demande en cours (timeout ou annulation)
   * sans libérer le canal : l'exécution continue jusqu'à terminaison
   * réelle, signal avorté pour lui permettre de se terminer vite.
   */
  private abandonRunning(
    req: InternalRequest,
    error: Error,
    event: 'timeout' | 'cancelled',
    counter: 'timedOut' | 'cancelled',
  ): void {
    req.callerSettled = true;
    req.abandonedByCaller = true;
    this.counters[counter]++;
    this.emit(event, req, error);
    req.controller.abort(error);
    req.reject(error);
  }

  private onExecTimeout(req: InternalRequest): void {
    if (req.callerSettled || this.running !== req) return;
    req.execTimer = null;
    this.abandonRunning(
      req,
      new CommandTimeoutError(req.label, 'exécution', req.timeoutMs),
      'timeout',
      'timedOut',
    );
  }

  private onWaitTimeout(req: InternalRequest): void {
    const at = this.waiting.indexOf(req);
    if (at === -1 || req.callerSettled) return;
    this.waiting.splice(at, 1);
    req.waitTimer = null;
    this.detachExternalAbort(req);
    req.callerSettled = true;
    this.counters.timedOut++;
    const error = new CommandTimeoutError(req.label, 'attente', req.maxWaitMs);
    req.controller.abort(error);
    this.emit('wait-timeout', req, error);
    req.reject(error);
  }

  private onExternalAbort(req: InternalRequest): void {
    if (req.callerSettled) return;
    const error = new CommandCancelledError(req.label, req.externalSignal?.reason);
    const at = this.waiting.indexOf(req);
    if (at !== -1) {
      // En attente : retrait sans exécution.
      this.waiting.splice(at, 1);
      this.clearWaitTimer(req);
      req.callerSettled = true;
      this.counters.cancelled++;
      req.controller.abort(error);
      this.emit('cancelled', req, error);
      req.reject(error);
      return;
    }
    if (this.running === req) {
      this.abandonRunning(req, error, 'cancelled', 'cancelled');
    }
    // Ni en attente ni en cours : déjà terminée, rien à faire (le
    // listener est détaché à la terminaison, ceci est une ceinture).
  }

  private clearWaitTimer(req: InternalRequest): void {
    if (req.waitTimer) {
      clearTimeout(req.waitTimer);
      req.waitTimer = null;
    }
  }

  private detachExternalAbort(req: InternalRequest): void {
    if (req.externalSignal && req.onExternalAbort) {
      req.externalSignal.removeEventListener('abort', req.onExternalAbort);
    }
    req.onExternalAbort = null;
  }
}
