/**
 * One worker tab.
 *
 * Every tab asks for one exclusive navigator.locks lock and holds it for its
 * lifetime; the browser queues the others. The holder is the leader (the only
 * tab that sends requests to X or writes state); the rest are read-only and
 * the next in the queue takes over when the leader's page goes away.
 *
 * Web Locks are partitioned (for example an incognito window has its own),
 * while userscript storage may be shared. The leader therefore also writes a
 * heartbeat with its tab ID. Seeing another tab's heartbeat change while this
 * tab leads means two leaders exist; both stop rather than race. Without Web
 * Locks automation is disabled instead of emulating a lock with storage.
 */
import { COORD } from '../config.ts';
import type { KV } from '../storage/kv.ts';
import { KEYS } from '../storage/store.ts';
import type { Clock } from '../util/time.ts';

interface LockManagerLike {
  request(name: string, options: { mode?: 'exclusive' | 'shared' }, callback: (lock: unknown) => Promise<unknown>): Promise<unknown>;
}

export function getLockManager(nav: unknown): LockManagerLike | null {
  const locks = (nav as { locks?: Partial<LockManagerLike> } | undefined)?.locks;
  return locks && typeof locks.request === 'function' ? (locks as LockManagerLike) : null;
}

/**
 *  waiting      queued behind another tab (read-only)
 *  confirming   holds the lock; waits for a previous leader's heartbeat to go stale
 *  leader       may act
 *  conflict     another leader exists outside this tab's lock partition
 *  unavailable  no Web Locks in this context
 */
export type Role = 'waiting' | 'confirming' | 'leader' | 'conflict' | 'unavailable';

interface Beat {
  tab: string;
  at: number;
}

function parseBeat(raw: string | undefined): Beat | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Beat>;
    return typeof v.tab === 'string' && typeof v.at === 'number' ? { tab: v.tab, at: v.at } : null;
  } catch {
    return null;
  }
}

export class Leadership {
  private role_: Role = 'waiting';
  private release: (() => void) | null = null;
  private foreignAt = 0;
  private watching = false;
  private listeners: ((r: Role) => void)[] = [];
  message = '';

  constructor(
    private readonly locks: LockManagerLike | null,
    private readonly kv: KV,
    private readonly clock: Clock,
    readonly tabId: string,
  ) {}

  get role(): Role {
    return this.role_;
  }

  onChange(fn: (r: Role) => void): void {
    this.listeners.push(fn);
  }

  private set(role: Role, message = ''): void {
    if (this.role_ === role && this.message === message) return;
    this.role_ = role;
    this.message = message;
    for (const l of this.listeners) l(role);
  }

  /** Queue for the leader lock. Resolves once the request is queued (not when granted). */
  start(): void {
    if (!this.locks) {
      this.set('unavailable', 'This browser context has no Web Locks (navigator.locks), so only one worker tab cannot be guaranteed. Automation is off.');
      return;
    }
    if (this.role_ === 'conflict') return;
    if (!this.watching) {
      this.watching = true;
      this.kv.watch(KEYS.heartbeat, (_k, value) => {
        const b = parseBeat(value);
        if (b && b.tab !== this.tabId && this.role_ === 'leader') this.conflict();
        // The previous leader cleared its heartbeat on the way out: take over now, not at the next beat.
        else if (!b && this.role_ === 'confirming') void this.beat().catch(() => undefined);
      });
    }
    this.set('waiting');
    void this.locks
      .request(COORD.leaderLock, { mode: 'exclusive' }, () => {
        if (this.role_ === 'conflict') return Promise.resolve();
        this.set('confirming');
        void this.beat();
        return new Promise<void>((r) => (this.release = r));
      })
      .catch((e: unknown) => this.set('unavailable', `Web Locks request failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  private conflict(): void {
    this.set(
      'conflict',
      'Another tab is running this script with the same storage but outside this tab’s browser locks (for example an incognito or second window). Both stopped. Close the other one, then reload this tab.',
    );
    this.release?.();
    this.release = null;
  }

  /** Heartbeat step; call every COORD.heartbeatMs and before acting after a wake. */
  async beat(): Promise<void> {
    if (this.role_ !== 'confirming' && this.role_ !== 'leader') return;
    const now = this.clock.now();
    const cur = parseBeat(await this.kv.get(KEYS.heartbeat));
    if (cur && cur.tab !== this.tabId) {
      if (this.role_ === 'leader') return this.conflict();
      // A previous leader may have closed without clearing its heartbeat.
      if (now - cur.at < COORD.heartbeatStaleMs) {
        if (this.foreignAt && cur.at > this.foreignAt) return this.conflict();
        this.foreignAt = cur.at;
        return;
      }
    }
    await this.kv.set(KEYS.heartbeat, JSON.stringify({ tab: this.tabId, at: now } satisfies Beat));
    this.set('leader');
  }

  /**
   * Best-effort cleanup when the page goes away. The heartbeat delete is issued
   * synchronously, before the lock is released: a closing page may never resume
   * after an await, and the next tab should not have to wait for the heartbeat
   * to go stale. A leader's heartbeat is its own (a foreign one means conflict).
   */
  async stop(): Promise<void> {
    const cleared = this.role_ === 'leader' ? this.kv.delete(KEYS.heartbeat).catch(() => undefined) : undefined;
    this.release?.();
    this.release = null;
    this.foreignAt = 0;
    if (this.role_ !== 'conflict' && this.role_ !== 'unavailable') this.set('waiting', 'This page was hidden; it rejoins the queue if it is shown again.');
    await cleared;
  }
}
