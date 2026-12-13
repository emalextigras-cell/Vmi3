import { describe, expect, it } from 'vitest';
import {
  COMMAND_PRIORITY, CommandCancelledError, CommandChannel, CommandSupersededError,
  CommandTimeoutError, type CommandChannelEvent,
} from './command-channel';
import { StepTimeout } from './session-helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('CommandChannel — sérialisation', () => {
  it('une seule exécution à la fois, FIFO à priorité égale, résultats propagés', async () => {
    const channel = new CommandChannel();
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const make = (label: string, ms: number) => channel.enqueue({
      label,
      execute: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(`début ${label}`);
        await sleep(ms);
        active--;
        order.push(`fin ${label}`);
        return label.toUpperCase();
      },
    });
    const results = await Promise.all([make('a', 20), make('b', 0), make('c', 5)]);
    expect(results).toEqual(['A', 'B', 'C']);
    expect(maxActive).toBe(1);
    expect(order).toEqual(['début a', 'fin a', 'début b', 'fin b', 'début c', 'fin c']);
    expect(channel.snapshot()).toMatchObject({
      running: null,
      waiting: [],
      counters: { succeeded: 3, failed: 0, timedOut: 0, cancelled: 0, superseded: 0 },
    });
  });

  it('priorité : l’historique en attente passe devant le polling, sans préempter l’exécution en cours', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const order: string[] = [];
    const running = channel.enqueue({
      label: 'poll.state',
      priority: COMMAND_PRIORITY.poll,
      execute: async () => { order.push('poll.state'); await gate.promise; },
    });
    const poll2 = channel.enqueue({
      label: 'poll.room',
      priority: COMMAND_PRIORITY.poll,
      execute: () => { order.push('poll.room'); },
    });
    const history = channel.enqueue({
      label: 'history.count',
      priority: COMMAND_PRIORITY.history,
      execute: () => { order.push('history.count'); },
    });
    const manual = channel.enqueue({
      label: 'prioritaire',
      priority: COMMAND_PRIORITY.manual,
      execute: () => { order.push('prioritaire'); },
    });
    // En attente triée dans l'ordre d'exécution prévu.
    expect(channel.snapshot().waiting.map((w) => w.label))
      .toEqual(['prioritaire', 'history.count', 'poll.room']);
    expect(channel.snapshot().running?.label).toBe('poll.state');
    gate.resolve();
    await Promise.all([running, poll2, history, manual]);
    expect(order).toEqual(['poll.state', 'prioritaire', 'history.count', 'poll.room']);
  });

  it('erreur propagée telle quelle à l’appelant, la file continue (rejet async et jet synchrone)', async () => {
    const channel = new CommandChannel();
    const boom = new Error('écriture refusée');
    const failing = channel.enqueue({ label: 'a', execute: async () => { throw boom; } });
    const throwing = channel.enqueue({
      label: 'b',
      execute: () => { throw 'jet non-Error'; },
    });
    const after = channel.enqueue({ label: 'c', execute: () => 42 });
    await expect(failing).rejects.toBe(boom);
    await expect(throwing).rejects.toBe('jet non-Error');
    await expect(after).resolves.toBe(42);
    expect(channel.snapshot().counters).toMatchObject({ succeeded: 1, failed: 2 });
  });
});

describe('CommandChannel — timeouts', () => {
  it('timeout d’exécution : appelant rejeté, signal avorté, canal tenu jusqu’à terminaison réelle', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const seen: { signal: AbortSignal | null } = { signal: null };
    const slow = channel.enqueue({
      label: 'history.prepare',
      timeoutMs: 10,
      execute: (signal) => { seen.signal = signal; return gate.promise; },
    });
    const slowAssertion = expect(slow).rejects.toMatchObject({
      name: 'TimeoutError', label: 'history.prepare', phase: 'exécution', timeoutMs: 10,
    });
    let nextStarted = false;
    const next = channel.enqueue({
      label: 'poll.state',
      execute: () => { nextStarted = true; return 'ok'; },
    });
    await slowAssertion;
    await expect(slow).rejects.toBeInstanceOf(StepTimeout);
    expect(seen.signal?.aborted).toBe(true);
    expect(seen.signal?.reason).toBeInstanceOf(CommandTimeoutError);
    // L'appelant est rejeté mais l'écriture pendante tient le canal :
    // la demande suivante ne démarre pas par-dessus.
    await sleep(10);
    expect(nextStarted).toBe(false);
    expect(channel.snapshot().running).toMatchObject({
      label: 'history.prepare', abandonedByCaller: true,
    });
    gate.reject(new Error('terminaison tardive'));
    await expect(next).resolves.toBe('ok');
    expect(nextStarted).toBe(true);
    // Pas de double comptage : timeout pour l'appelant, rien d'autre.
    expect(channel.snapshot().counters)
      .toMatchObject({ succeeded: 1, failed: 0, timedOut: 1 });
  });

  it('maxWaitMs expiré : demande retirée sans être exécutée, exécution en cours intacte', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const running = channel.enqueue({ label: 'a', execute: () => gate.promise });
    let executed = false;
    const waiting = channel.enqueue({
      label: 'poll.state',
      maxWaitMs: 10,
      execute: () => { executed = true; },
    });
    await expect(waiting).rejects.toMatchObject({
      name: 'TimeoutError', label: 'poll.state', phase: 'attente', timeoutMs: 10,
    });
    expect(executed).toBe(false);
    expect(channel.waitingCount).toBe(0);
    expect(channel.busy).toBe(true);
    gate.resolve();
    await running;
    expect(channel.snapshot().counters).toMatchObject({ succeeded: 1, timedOut: 1 });
  });

  it('timeout par défaut du canal, et Infinity le désactive', async () => {
    const channel = new CommandChannel({ defaultTimeoutMs: 10 });
    const gate = deferred();
    const byDefault = channel.enqueue({ label: 'a', execute: () => gate.promise });
    await expect(byDefault).rejects.toBeInstanceOf(CommandTimeoutError);
    gate.resolve();
    await sleep(0); // libération du canal après terminaison réelle

    const gate2 = deferred<string>();
    const noTimeout = channel.enqueue({
      label: 'b',
      timeoutMs: Number.POSITIVE_INFINITY,
      execute: () => gate2.promise,
    });
    await sleep(25);
    expect(channel.snapshot().running?.label).toBe('b');
    gate2.resolve('fait');
    await expect(noTimeout).resolves.toBe('fait');
  });
});

describe('CommandChannel — annulation', () => {
  it('annulation en attente : jamais exécutée, les autres demandes continuent', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const running = channel.enqueue({ label: 'a', execute: () => gate.promise });
    const controller = new AbortController();
    let executed = false;
    const cancelled = channel.enqueue({
      label: 'b',
      signal: controller.signal,
      execute: () => { executed = true; },
    });
    const after = channel.enqueue({ label: 'c', execute: () => 'c' });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError', label: 'b' });
    await expect(cancelled).rejects.toBeInstanceOf(CommandCancelledError);
    gate.resolve();
    await running;
    await expect(after).resolves.toBe('c');
    expect(executed).toBe(false);
    expect(channel.snapshot().counters).toMatchObject({ succeeded: 2, cancelled: 1 });
  });

  it('annulation en exécution : appelant rejeté, signal avorté, canal tenu jusqu’à terminaison', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const controller = new AbortController();
    const seen: { signal: AbortSignal | null } = { signal: null };
    const running = channel.enqueue({
      label: 'a',
      signal: controller.signal,
      execute: (signal) => { seen.signal = signal; return gate.promise; },
    });
    const assertion = expect(running).rejects.toMatchObject({ name: 'AbortError', label: 'a' });
    let nextStarted = false;
    const next = channel.enqueue({ label: 'b', execute: () => { nextStarted = true; } });
    controller.abort(new Error('déconnexion demandée'));
    await assertion;
    expect(seen.signal?.aborted).toBe(true);
    await sleep(10);
    expect(nextStarted).toBe(false);
    gate.resolve();
    await next;
    expect(nextStarted).toBe(true);
    expect(channel.snapshot().counters).toMatchObject({ succeeded: 1, cancelled: 1 });
  });

  it('signal déjà avorté : rejet immédiat sans remplacer la demande en attente de même clé', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const running = channel.enqueue({ label: 'a', execute: () => gate.promise });
    let waitingExecuted = false;
    const waiting = channel.enqueue({
      label: 'poll.state',
      replaceKey: 'poll.state',
      execute: () => { waitingExecuted = true; return 'ancien'; },
    });
    const controller = new AbortController();
    controller.abort();
    const dead = channel.enqueue({
      label: 'poll.state',
      replaceKey: 'poll.state',
      signal: controller.signal,
      execute: () => 'nouveau',
    });
    await expect(dead).rejects.toMatchObject({ name: 'AbortError' });
    expect(channel.snapshot().waiting.map((w) => w.label)).toEqual(['poll.state']);
    gate.resolve();
    await running;
    await expect(waiting).resolves.toBe('ancien');
    expect(waitingExecuted).toBe(true);
    expect(channel.snapshot().counters).toMatchObject({ superseded: 0, cancelled: 1 });
  });

  it('cancelWaiting rejette l’attente, épargne l’exécution, canal réutilisable', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const running = channel.enqueue({ label: 'a', execute: () => gate.promise });
    const w1 = channel.enqueue({ label: 'b', execute: () => 'b' });
    const w2 = channel.enqueue({ label: 'c', execute: () => 'c' });
    const a1 = expect(w1).rejects.toMatchObject({ name: 'AbortError', label: 'b' });
    const a2 = expect(w2).rejects.toThrow('déconnexion');
    expect(channel.cancelWaiting('déconnexion')).toBe(2);
    await Promise.all([a1, a2]);
    expect(channel.waitingCount).toBe(0);
    gate.resolve();
    await running;
    await expect(channel.enqueue({ label: 'd', execute: () => 'd' })).resolves.toBe('d');
    expect(channel.snapshot().counters).toMatchObject({ succeeded: 2, cancelled: 2 });
  });
});

describe('CommandChannel — remplacement par clé', () => {
  it('une demande en attente est remplacée par la plus récente de même clé, jamais exécutée', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const running = channel.enqueue({ label: 'history.count', execute: () => gate.promise });
    const executed: string[] = [];
    const old = channel.enqueue({
      label: 'poll.state',
      replaceKey: 'poll.state',
      execute: () => { executed.push('ancien'); return 'ancien'; },
    });
    const oldAssertion = expect(old).rejects.toBeInstanceOf(CommandSupersededError);
    const fresh = channel.enqueue({
      label: 'poll.state',
      replaceKey: 'poll.state',
      execute: () => { executed.push('nouveau'); return 'nouveau'; },
    });
    // Au plus une en attente par clé.
    expect(channel.snapshot().waiting).toHaveLength(1);
    gate.resolve();
    await running;
    await oldAssertion;
    await expect(fresh).resolves.toBe('nouveau');
    expect(executed).toEqual(['nouveau']);
    expect(channel.snapshot().counters).toMatchObject({ succeeded: 2, superseded: 1 });
  });

  it('une demande en cours n’est jamais remplacée : la nouvelle attend son tour', async () => {
    const channel = new CommandChannel();
    const gate = deferred();
    const executed: string[] = [];
    const running = channel.enqueue({
      label: 'poll.state',
      replaceKey: 'poll.state',
      execute: async () => { executed.push('en cours'); await gate.promise; return 'en cours'; },
    });
    const next = channel.enqueue({
      label: 'poll.state',
      replaceKey: 'poll.state',
      execute: () => { executed.push('suivant'); return 'suivant'; },
    });
    expect(channel.snapshot().running?.label).toBe('poll.state');
    expect(channel.waitingCount).toBe(1);
    gate.resolve();
    await expect(running).resolves.toBe('en cours');
    await expect(next).resolves.toBe('suivant');
    expect(executed).toEqual(['en cours', 'suivant']);
    expect(channel.snapshot().counters.superseded).toBe(0);
  });
});

describe('CommandChannel — état observable', () => {
  it('snapshot, subscribe immédiat, désabonnement, copies défensives', async () => {
    let now = 1_000;
    const channel = new CommandChannel({ now: () => now });
    const seen: string[] = [];
    const unsubscribe = channel.subscribe((s) => {
      seen.push(`${s.running?.label ?? '-'}|${s.waiting.map((w) => w.label).join(',')}`);
    });
    expect(seen).toEqual(['-|']); // appel immédiat

    const gate = deferred();
    const running = channel.enqueue({
      label: 'a', priority: COMMAND_PRIORITY.history, execute: () => gate.promise,
    });
    now = 1_050;
    const waiting = channel.enqueue({
      label: 'b', replaceKey: 'b', execute: () => 'b',
    });
    const snap = channel.snapshot();
    expect(snap.running).toMatchObject({
      label: 'a', priority: COMMAND_PRIORITY.history, enqueuedAt: 1_000, startedAt: 1_000,
      replaceKey: null, abandonedByCaller: false,
    });
    expect(snap.waiting[0]).toMatchObject({
      label: 'b', enqueuedAt: 1_050, startedAt: null, replaceKey: 'b',
    });
    // Muter la copie ne touche pas le canal.
    snap.waiting.length = 0;
    snap.counters.succeeded = 99;
    expect(channel.waitingCount).toBe(1);
    expect(channel.snapshot().counters.succeeded).toBe(0);

    unsubscribe();
    gate.resolve();
    await running;
    await waiting;
    expect(seen).toContain('a|');
    expect(seen).toContain('a|b');
    expect(seen.at(-1)).toBe('a|b'); // rien après désabonnement
  });

  it('événements onEvent dans l’ordre, écouteur fautif sans effet sur la file', async () => {
    const events: CommandChannelEvent[] = [];
    const channel = new CommandChannel({
      onEvent: (e) => { events.push(e); throw new Error('diagnostic cassé'); },
    });
    channel.subscribe(() => { throw new Error('écouteur cassé'); });
    const gate = deferred();
    const a = channel.enqueue({ label: 'a', timeoutMs: 5, execute: () => gate.promise });
    const aAssertion = expect(a).rejects.toBeInstanceOf(CommandTimeoutError);
    const b = channel.enqueue({ label: 'b', execute: () => 'b' });
    await aAssertion;
    gate.resolve();
    await expect(b).resolves.toBe('b');
    expect(events.map((e) => `${e.type}:${e.label}`)).toEqual([
      'enqueued:a', 'started:a', 'enqueued:b', 'timeout:a',
      'late-settled:a', 'started:b', 'succeeded:b',
    ]);
    const timeout = events.find((e) => e.type === 'timeout');
    expect(timeout?.errorName).toBe('TimeoutError');
    expect(timeout?.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('CommandChannel — validation', () => {
  it('demande invalide : TypeError immédiat, rien en file', () => {
    const channel = new CommandChannel();
    expect(() => channel.enqueue({ label: '  ', execute: () => 1 })).toThrow(TypeError);
    expect(() => channel.enqueue({ label: 'a', timeoutMs: 0, execute: () => 1 })).toThrow(TypeError);
    expect(() => channel.enqueue({ label: 'a', maxWaitMs: -5, execute: () => 1 })).toThrow(TypeError);
    expect(() => channel.enqueue({
      label: 'a', priority: Number.NaN, execute: () => 1,
    })).toThrow(TypeError);
    expect(() => new CommandChannel({ defaultTimeoutMs: 0 })).toThrow(TypeError);
    expect(channel.snapshot()).toMatchObject({ running: null, waiting: [] });
  });
});
