import { describe, expect, it } from 'vitest';
import { ScreenWakeLock, type VisibilityLike, type WakeLockEvent, type WakeLockLike, type WakeLockSentinelLike } from './wake-lock';

const flush = () => new Promise((r) => setTimeout(r, 0));

class FakeSentinel implements WakeLockSentinelLike {
  released = false;
  releaseCalls = 0;
  private listeners = new Set<() => void>();
  async release(): Promise<void> {
    this.releaseCalls++;
    this.released = true;
    this.listeners.forEach((l) => { l(); });
  }
  addEventListener(_t: 'release', l: () => void): void { this.listeners.add(l); }
  removeEventListener(_t: 'release', l: () => void): void { this.listeners.delete(l); }
  /** Libération par le système (page masquée). */
  systemRelease(): void {
    this.released = true;
    this.listeners.forEach((l) => { l(); });
  }
}

class FakeVisibility implements VisibilityLike {
  visibilityState = 'visible';
  private listeners = new Set<() => void>();
  addEventListener(_t: 'visibilitychange', l: () => void): void { this.listeners.add(l); }
  removeEventListener(_t: 'visibilitychange', l: () => void): void { this.listeners.delete(l); }
  set(state: string): void {
    this.visibilityState = state;
    this.listeners.forEach((l) => { l(); });
  }
}

function makeLock(opts: { refuse?: boolean; unsupported?: boolean; hang?: boolean } = {}) {
  const sentinels: FakeSentinel[] = [];
  const events: WakeLockEvent[] = [];
  let requests = 0;
  const api: WakeLockLike | undefined = opts.unsupported ? undefined : {
    async request(type: 'screen') {
      requests++;
      expect(type).toBe('screen');
      if (opts.refuse) throw Object.assign(new Error('refusé'), { name: 'NotAllowedError' });
      if (opts.hang) return new Promise<WakeLockSentinelLike>(() => { /* pendante */ });
      const sentinel = new FakeSentinel();
      sentinels.push(sentinel);
      return sentinel;
    },
  };
  const visibility = new FakeVisibility();
  const lock = new ScreenWakeLock(api, visibility, (_held, event) => events.push(event));
  return { lock, sentinels, events, visibility, requests: () => requests };
}

describe('ScreenWakeLock', () => {
  it('acquiert, tient, libère', async () => {
    const { lock, sentinels, events, requests } = makeLock();
    lock.acquire();
    lock.acquire(); // doublon sans effet
    await flush();
    expect(lock.held).toBe(true);
    expect(lock.supported).toBe(true);
    expect(requests()).toBe(1);
    lock.release();
    await flush();
    expect(lock.held).toBe(false);
    expect(sentinels[0]?.releaseCalls).toBe(1);
    expect(events).toEqual(['acquired', 'released']);
  });

  it('non supporté : échec silencieux, pas de spam', async () => {
    const { lock, events } = makeLock({ unsupported: true });
    lock.acquire();
    lock.acquire();
    await flush();
    expect(lock.held).toBe(false);
    expect(lock.supported).toBe(false);
    expect(events).toEqual(['unsupported']);
  });

  it('refusé : échec silencieux, réessai possible au retour visible', async () => {
    const { lock, events, visibility, requests } = makeLock({ refuse: true });
    lock.acquire();
    await flush();
    expect(lock.held).toBe(false);
    visibility.set('hidden');
    visibility.set('visible');
    await flush();
    expect(requests()).toBe(2);
    expect(events).toEqual(['refused']);
  });

  it('libéré par le système en page masquée, ré-acquis au retour visible pendant le transfert', async () => {
    const { lock, sentinels, events, visibility } = makeLock();
    lock.acquire();
    await flush();
    expect(lock.held).toBe(true);
    visibility.set('hidden');
    sentinels[0]?.systemRelease();
    expect(lock.held).toBe(false);
    visibility.set('visible');
    await flush();
    expect(lock.held).toBe(true);
    expect(sentinels).toHaveLength(2);
    expect(events).toEqual(['acquired', 'released-by-system', 'acquired']);
  });

  it('pas de ré-acquisition après libération volontaire (fin de transfert)', async () => {
    const { lock, visibility, requests } = makeLock();
    lock.acquire();
    await flush();
    lock.release();
    visibility.set('hidden');
    visibility.set('visible');
    await flush();
    expect(requests()).toBe(1);
    expect(lock.held).toBe(false);
  });

  it('libération pendant une demande pendante : le sentinel tardif est relâché', async () => {
    const sentinel = new FakeSentinel();
    const deferred: { resolve: ((s: WakeLockSentinelLike) => void) | null } = { resolve: null };
    const api: WakeLockLike = {
      request: () => new Promise<WakeLockSentinelLike>((r) => { deferred.resolve = r; }),
    };
    const lock = new ScreenWakeLock(api, new FakeVisibility(), () => {});
    lock.acquire();
    lock.release();
    deferred.resolve?.(sentinel);
    await flush();
    expect(lock.held).toBe(false);
    expect(sentinel.releaseCalls).toBe(1);
  });

  it('demande en page masquée différée au retour visible', async () => {
    const { lock, visibility, requests } = makeLock();
    visibility.set('hidden');
    lock.acquire();
    await flush();
    expect(requests()).toBe(0);
    visibility.set('visible');
    await flush();
    expect(lock.held).toBe(true);
  });
});
