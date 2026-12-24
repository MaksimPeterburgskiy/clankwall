/**
 * The engine of one tab. Only the leader tab (coord/leader.ts) loads state
 * for writing, sends requests to X and writes storage; other tabs reload the
 * stored state read-only and may only pause and export.
 *
 * Each tick executes one action from decide(). Every write to X follows the
 * same path: check the owner, persist the intent, send, record the answer,
 * apply it, delete the intent. A crash anywhere leaves either nothing sent or
 * an intent that is reconciled by one relationship read before anything else.
 */
import { COORD, ENGINE, FEED, MAINTENANCE, MIN, RATES, SEC } from '../config.ts';
import type { Role } from '../coord/leader.ts';
import { downloadCombinedFeed, type HttpGet } from '../feed/download.ts';
import type { KV } from '../storage/kv.ts';
import { newFeed, newMeta } from '../storage/schema.ts';
import { KEYS, OwnerData, Store } from '../storage/store.ts';
import { applyImport, buildExport, freshState, parseImport } from '../storage/transfer.ts';
import type { Intent, Outcome, StopCode, StopInfo } from '../types.ts';
import { buildView, type HaltCode, type View } from '../ui/view.ts';
import { parseIdList, randomId } from '../util/ids.ts';
import { fmtDuration, type Clock } from '../util/time.ts';
import type { XApi, XFail } from '../x/client.ts';
import { readSession } from '../x/session.ts';
import { decide, handle } from './decide.ts';
import { adoptSpacingDefault, onAnswered, onRateLimited, onTransient, pruneMaint } from './rates.ts';
import {
  addLog,
  applyFeedFailure,
  applyList,
  applyOutcome,
  applyUnchanged,
  classifyBatch,
  ctxOf,
  isStale,
  queuedBlocks,
  reconcileIntent,
  requeueFollowed,
  removalCandidate,
  removalDue,
  retryable,
} from './reconcile.ts';

interface EngineDeps {
  kv: KV;
  clock: Clock;
  /** document.cookie (read before every action; nothing is stored). */
  cookies: () => string;
  /** location.pathname */
  path: () => string;
  x: XApi;
  feedGet: HttpGet;
  /** Re-check leadership (heartbeat) after a long gap; it changes the role through setRole(). */
  confirmLeader?: () => Promise<void>;
  /** Desktop notification (GM.notification); errors are ignored. */
  notify?: (title: string, text: string) => void;
}

export interface CommandResult {
  ok: boolean;
  message: string;
  /** Export file contents. */
  data?: string;
}

/** x.com routes where the script does nothing (checked before every action). */
const QUIET_ROUTES = [/^\/login(\/|$)/, /^\/logout(\/|$)/, /^\/i\/flow\//, /^\/account\/access(\/|$)/];

function routeAllowed(path: string): boolean {
  return !QUIET_ROUTES.some((re) => re.test(path));
}

const READ_ONLY: CommandResult = {
  ok: false,
  message: 'Use the active X tab to change settings.',
};

const STOP_FOR: Record<'auth' | 'account' | 'unknown' | 'gone', StopCode> = {
  auth: 'auth',
  account: 'account',
  unknown: 'unknown',
  gone: 'unknown',
};

/** Followers reload stored state at most this often. */
const FOLLOWER_RELOAD_MS = 5 * SEC;

class StorageFailure extends Error {}

export class Engine {
  readonly store: Store;
  private role: Role = 'waiting';
  private roleMessage = '';
  private owner: string | null = null;
  private data: OwnerData | null = null;
  private problems: string[] = [];
  private halted: { code: HaltCode; message: string } | null = null;
  private blocked: View['blocked'] = null;
  private manualRefresh = false;
  private pauseAt = 0;
  private followerDirty = true;
  private loadedAt = 0;
  private lastTickAt = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private wakeFn: (() => void) | null = null;
  /** A wake that arrived while no sleep was pending (for example during a tick). */
  private wakePending = false;
  /** Bumped on every leadership change; a load started under an older role is discarded. */
  private roleGen = 0;
  private listeners: ((v: View) => void)[] = [];

  constructor(private readonly d: EngineDeps) {
    this.store = new Store(d.kv);
  }

  /* ---------------------------------------------------------------- */
  /* Wiring                                                            */
  /* ---------------------------------------------------------------- */

  get view(): View {
    return buildView({
      now: this.d.clock.now(),
      role: this.role,
      roleMessage: this.roleMessage,
      owner: this.owner,
      halted: this.halted,
      blocked: this.blocked,
      problems: this.problems,
      data: this.data,
      manualRefresh: this.manualRefresh,
    });
  }

  onView(cb: (v: View) => void): void {
    this.listeners.push(cb);
  }

  private publish(): void {
    if (!this.listeners.length) return;
    const v = this.view;
    for (const cb of this.listeners) {
      try {
        cb(v);
      } catch {
        /* the panel never breaks the engine */
      }
    }
  }

  /** Leadership changes (coord/leader.ts). */
  setRole(role: Role, message = ''): void {
    if (role === this.role && message === this.roleMessage) return;
    const wasLeader = this.role === 'leader';
    this.role = role;
    this.roleMessage = message;
    // A new leader reloads from storage; a former leader drops its working copy.
    if (role === 'leader' || wasLeader) {
      this.data = null;
      this.followerDirty = true;
      this.roleGen++;
    }
    this.publish();
    this.wake();
  }

  /** Sleep until `ms` passes or something wakes the engine. */
  sleep(ms: number): Promise<void> {
    if (this.wakePending) {
      this.wakePending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (this.wakeFn === finish) this.wakeFn = null;
        resolve();
      };
      this.wakeFn = finish;
      void this.d.clock.sleep(ms).then(finish);
    });
  }

  wake(): void {
    if (this.wakeFn) this.wakeFn();
    else this.wakePending = true;
  }

  /** Navigation, visibility or focus: the next tick re-checks route and owner. */
  nudge(): void {
    this.wake();
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private notify(title: string, text: string): void {
    try {
      this.d.notify?.(title, text);
    } catch {
      /* ignore */
    }
  }

  private halt(code: HaltCode, message: string): void {
    if (this.halted) return;
    this.halted = { code, message };
    this.notify('Clankwall stopped in this tab', message);
  }

  private watchOwner(owner: string): void {
    const onState = () => {
      if (this.role !== 'leader') {
        this.followerDirty = true;
        this.wake();
      }
    };
    for (const k of [KEYS.meta(owner), KEYS.feed(owner), KEYS.sched(owner), KEYS.intent(owner), KEYS.log(owner)])
      this.d.kv.watch(k, onState);
    this.d.kv.watch(KEYS.pause(owner), (_k, v) => {
      // A pause from any tab takes effect before this tab's next request.
      const at = Number(v);
      if (Number.isFinite(at) && at > this.pauseAt) this.pauseAt = at;
      this.wake();
    });
  }

  /* ---------------------------------------------------------------- */
  /* Tick                                                              */
  /* ---------------------------------------------------------------- */

  /** Run one step. Returns the delay before the next tick. */
  tick(): Promise<number> {
    return this.exclusive(async () => {
      // This tick sees every change made so far; only later wakes need another one.
      this.wakePending = false;
      let delay: number = ENGINE.maxSleepMs;
      try {
        delay = await this.step();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (e instanceof StorageFailure)
          this.halt('storage', `Saving state failed (${msg}). Nothing more is sent from this tab; reload it.`);
        else this.halt('internal', `Internal error: ${msg}. Nothing more is sent from this tab; reload it.`);
      }
      this.publish();
      return Math.min(Math.max(delay, ENGINE.minSleepMs), ENGINE.maxSleepMs);
    });
  }

  /** Checks shared by ticks and commands; returns the owner or null. */
  private session(): string | null {
    if (this.halted) return null;
    if (!routeAllowed(this.d.path())) {
      this.blocked = { code: 'route', message: 'Inactive on X sign-in and account-access pages.' };
      return null;
    }
    const owner = readSession(this.d.cookies()).ownerId;
    if (!owner) {
      this.blocked = {
        code: 'no_owner',
        message: 'Sign in to X and reload this tab.',
      };
      return null;
    }
    if (this.owner && owner !== this.owner) {
      this.halt('owner_changed', 'X account changed. Reload to switch accounts.');
      return null;
    }
    this.blocked = null;
    if (!this.owner) {
      this.owner = owner;
      this.watchOwner(owner);
    }
    return owner;
  }

  private async step(): Promise<number> {
    const now = this.d.clock.now();
    const gap = this.lastTickAt > 0 ? now - this.lastTickAt : 0;
    this.lastTickAt = now;
    const owner = this.session();
    if (!owner) return ENGINE.maxSleepMs;
    if (this.role === 'leader' && gap >= COORD.heartbeatStaleMs / 2 && this.d.confirmLeader) {
      // A tab that was frozen may have been replaced as leader: check before anything is sent.
      await this.d.confirmLeader().catch(() => undefined);
    }
    if (this.role !== 'leader') return this.followerStep(owner, now);
    if (!this.data && !(await this.loadLeader(owner, now))) return ENGINE.maxSleepMs;
    const d = this.data!;
    if (gap > ENGINE.maxSleepMs + 2 * MIN)
      addLog(d, now, `Resumed after ${fmtDuration(gap)} without activity (computer asleep or the tab was throttled).`);
    return this.leaderStep(d, now);
  }

  private async followerStep(owner: string, now: number): Promise<number> {
    const since = now - this.loadedAt;
    if (!this.followerDirty && this.loadedAt && since < ENGINE.maxSleepMs) return ENGINE.maxSleepMs - since;
    if (this.loadedAt && since < FOLLOWER_RELOAD_MS) return FOLLOWER_RELOAD_MS - since;
    this.followerDirty = false;
    this.loadedAt = now;
    const gen = this.roleGen;
    const r = await this.store.load(owner, now);
    // Leadership changed during the read: a new leader must load (and recover) its own copy.
    if (gen !== this.roleGen || this.role === 'leader') return ENGINE.minSleepMs;
    if (r.ok) {
      this.data = r.data;
      this.problems = [];
    } else {
      this.data = null;
      this.problems = r.problems;
    }
    return ENGINE.maxSleepMs;
  }

  private async save(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      throw new StorageFailure(e instanceof Error ? e.message : String(e));
    }
  }

  private async loadLeader(owner: string, now: number): Promise<boolean> {
    const r = await this.store.load(owner, now);
    if (!r.ok) {
      this.problems = r.problems;
      this.data = null;
      return false;
    }
    this.problems = [];
    const d = r.data;
    if (r.migrated) await this.save(() => this.store.saveMigration(d));
    if (r.fresh) {
      addLog(d, now, 'Installed. Waiting for Start.');
      await this.save(() => this.store.saveAll(d));
    }
    // An answer recorded before a crash is applied without asking X again.
    if (d.intent?.outcome) {
      const st = applyOutcome(d, d.intent, d.intent.outcome);
      addLog(
        d,
        now,
        `Recovered the recorded answer for ${d.intent.op} ${handle(d, d.intent.target)} (${st ?? 'no record'}).`,
      );
      d.intent = null;
      await this.save(async () => {
        await this.store.saveTargets(d);
        await this.store.saveIntent(d);
        await this.store.saveLog(d);
      });
    }
    // Upgrade a Clankwall-only installation on the first leader tick, respecting retry backoff.
    if (d.feed.accepted && !d.feed.accepted.levels && !d.feed.failures) {
      d.feed.nextAt = now;
    }
    const requeued = requeueFollowed(d, now);
    if (requeued) {
      addLog(
        d,
        now,
        `${requeued} account(s) you follow were skipped by an earlier version; they are queued to be blocked like the rest.`,
      );
      await this.save(async () => {
        await this.store.saveTargets(d);
        await this.store.saveLog(d);
      });
    }
    const spacing = adoptSpacingDefault(d.sched);
    if (spacing) {
      if (spacing.to !== spacing.from) {
        addLog(
          d,
          now,
          `Catch-up spacing changed from ${fmtDuration(spacing.from)} to ${fmtDuration(spacing.to)} (new default in this version).`,
        );
      } else if (spacing.from !== RATES.catchupSpacingMs && d.sched.phase === 'catchup') {
        addLog(
          d,
          now,
          `Catch-up spacing stays at ${fmtDuration(spacing.from)}: X rate-limited this job, so the faster default is not applied.`,
        );
      }
      await this.save(async () => {
        await this.store.saveSched(d);
        await this.store.saveLog(d);
      });
    }
    this.data = d;
    return true;
  }

  private async leaderStep(d: OwnerData, now: number): Promise<number> {
    const set = d.meta.settings;
    const pause = Math.max(this.pauseAt, await this.store.readPause(d.owner));
    // A pause in the same millisecond as enabling wins (enableTime() puts a later enable after it).
    if (set.enabled && pause > 0 && pause >= set.enabledAt) {
      set.enabled = false;
      addLog(d, now, 'Paused.');
      await this.save(async () => {
        await this.store.saveMeta(d);
        await this.store.saveLog(d);
      });
    }
    pruneMaint(d.sched, now);
    const manual = this.manualRefresh;
    const a = decide(d, { now, manualRefresh: manual });
    switch (a.kind) {
      case 'refresh':
        if (manual) this.manualRefresh = false;
        await this.refresh(d, a.why);
        return 0;
      case 'reconcile':
        await this.reconcileOpen(d, a.intent);
        return 0;
      case 'lookup':
        await this.lookupBatch(d, a.ids);
        return 0;
      case 'unblock':
        await this.unblock(d, a.id, a.ids);
        return 0;
      case 'block':
        await this.mutate(d, a.id, 'block');
        return 0;
      case 'completeJob':
        await this.completeJob(d, now);
        return 0;
      case 'wait':
        return a.until - now;
      case 'idle':
        return ENGINE.maxSleepMs;
    }
  }

  /** Last check before any request to X: leader, route, owner, not paused. */
  private mayAct(d: OwnerData): boolean {
    if (this.role !== 'leader' || this.halted) return false;
    if (this.pauseAt > 0 && this.pauseAt >= d.meta.settings.enabledAt) return false;
    return this.session() === d.owner;
  }

  private setStop(d: OwnerData, stop: StopInfo): void {
    d.sched.stop = stop;
    addLog(d, stop.at, `Stopped: ${stop.message}`);
    this.notify('Clankwall stopped', stop.message);
  }

  /* ---------------------------------------------------------------- */
  /* Feed                                                              */
  /* ---------------------------------------------------------------- */

  private async refresh(d: OwnerData, why: 'scheduled' | 'manual' | 'removal'): Promise<void> {
    const res = await downloadCombinedFeed(this.d.feedGet, this.d.clock, d.feed.accepted);
    const now = this.d.clock.now();
    if (!res.ok) {
      applyFeedFailure(d, now, `${res.error.kind}: ${res.error.message}`);
    } else if (res.kind === 'unchanged') {
      applyUnchanged(d, now, res.fetchedAt);
    } else {
      // A crash halfway through saving chunks must force a full refresh before any more writes.
      if (d.feed.accepted) {
        delete d.feed.accepted.etag;
        delete d.feed.lastSuccessAt;
        d.feed.nextAt = 0;
        await this.save(() => this.store.saveFeed(d));
      }
      applyList(d, res.feed, now);
    }
    if (why !== 'scheduled')
      addLog(d, now, why === 'manual' ? '(refresh requested in the panel)' : '(refresh before an unblock)');
    // Targets first: a crash then leaves the old feed info without its ETag, and the next refresh re-diffs.
    await this.save(async () => {
      await this.store.saveTargets(d);
      await this.store.saveFeed(d);
      await this.store.saveLog(d);
    });
  }

  /* ---------------------------------------------------------------- */
  /* Reads                                                             */
  /* ---------------------------------------------------------------- */

  /** A read answered under another signed-in account says nothing about this owner: discard it and stop. */
  private ownerMoved(d: OwnerData): boolean {
    if (readSession(this.d.cookies()).ownerId === d.owner) return false;
    this.halt('owner_changed', 'The signed-in X account changed during a request. This tab stopped; reload the page.');
    return true;
  }

  /** Record a failed read (lookup). */
  private readFailed(d: OwnerData, e: XFail, now: number, what: string): void {
    const s = d.sched;
    if (e.kind === 'rate_limit') {
      const eff = onRateLimited(s, e.rate, now, { phase: s.phase, isWrite: false, what: what.toLowerCase() });
      addLog(d, now, s.cooldown?.reason ?? 'Rate limited.');
      if (eff.stop) this.setStop(d, eff.stop);
    } else if (e.kind === 'transient') {
      const w = onTransient(s, now);
      addLog(d, now, `${what}: ${e.message}; retrying in ${fmtDuration(w)}.`);
    } else {
      this.setStop(d, { code: STOP_FOR[e.kind], message: `${what}: ${e.message}`, at: now });
    }
  }

  private async lookupBatch(d: OwnerData, ids: string[]): Promise<void> {
    if (!this.mayAct(d)) return;
    d.sched.lastReadAt = this.d.clock.now();
    const res = await this.d.x.lookup(ids);
    if (this.ownerMoved(d)) return;
    const now = this.d.clock.now();
    if (!res.ok) {
      this.readFailed(d, res.error, now, 'Relationship check');
    } else {
      onAnswered(d.sched, false);
      const b = classifyBatch(d, ids, res.value, now);
      addLog(
        d,
        now,
        `Checked ${ids.length} accounts. ${b.blockable} to block, ${b.preexisting} already blocked, ${b.gone} not found.`,
      );
    }
    await this.save(async () => {
      await this.store.saveTargets(d);
      await this.store.saveSched(d);
      await this.store.saveLog(d);
    });
  }

  /** Resolve an intent that has no recorded answer with one relationship read. */
  private async reconcileOpen(d: OwnerData, intent: Intent): Promise<void> {
    if (!this.mayAct(d)) return;
    const res = await this.d.x.lookup([intent.target]);
    if (this.ownerMoved(d)) return;
    const now = this.d.clock.now();
    if (!res.ok) {
      this.readFailed(d, res.error, now, `Re-check of ${handle(d, intent.target)}`);
      await this.save(async () => {
        await this.store.saveSched(d);
        await this.store.saveLog(d);
      });
      return;
    }
    onAnswered(d.sched, false);
    const result = reconcileIntent(d, intent, res.value.get(intent.target), now);
    addLog(d, now, `Re-checked the unanswered ${intent.op} of ${handle(d, intent.target)}: ${result}.`);
    d.intent = null;
    await this.save(async () => {
      await this.store.saveTargets(d);
      await this.store.saveSched(d);
      await this.store.saveIntent(d);
      await this.store.saveLog(d);
    });
  }

  /* ---------------------------------------------------------------- */
  /* Writes                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * Pre-unblock read and the unblock itself, as one step. The read covers every
   * due removal (one batch), so records that need no request (account gone, or
   * already unblocked by hand) are closed together instead of one read each.
   */
  private async unblock(d: OwnerData, id: string, due: string[]): Promise<void> {
    if (!this.mayAct(d)) return;
    const batch = [id, ...due.filter((x) => x !== id)].slice(0, RATES.lookupBatchMax);
    d.sched.lastReadAt = this.d.clock.now();
    const res = await this.d.x.lookup(batch);
    if (this.ownerMoved(d)) return;
    const now = this.d.clock.now();
    const persist = () =>
      this.save(async () => {
        await this.store.saveTargets(d);
        await this.store.saveMeta(d);
        await this.store.saveSched(d);
        await this.store.saveLog(d);
      });
    if (!res.ok) {
      this.readFailed(d, res.error, now, `Pre-unblock check of ${handle(d, id)}`);
      return persist();
    }
    onAnswered(d.sched, false);
    /** Close a record that needs no unblock request; false when the block is still in place. */
    const settle = (t: string): boolean => {
      const rel = res.value.get(t);
      if (rel?.screenName) d.update(t, { h: rel.screenName });
      if (!rel) {
        d.update(t, { s: 'gone', at: now, n: 'gone or suspended at unblock time; record closed' }, ['c', 'f']);
        addLog(d, now, `${handle(d, t)} no longer exists or is suspended; nothing to unblock, record closed.`);
        return true;
      }
      if (!rel.blocking) {
        d.update(
          t,
          { s: 'unblocked', at: now, n: 'already unblocked outside this script; will not be blocked again' },
          ['c', 'f', 'hold'],
        );
        const allow = d.meta.settings.allow;
        if (!allow.includes(t)) allow.push(t);
        addLog(
          d,
          now,
          `${handle(d, t)} was already unblocked outside this script. Recorded; added to “Always allow” so it is not blocked again.`,
        );
        return true;
      }
      return false;
    };
    for (const t of batch) if (t !== id) settle(t);
    if (settle(id)) return persist();
    d.update(id, { c: now });
    // Owner, "Keep blocked" and the switch are rechecked right before sending.
    const r = d.targets.get(id)!;
    if (!removalCandidate(d, id, r, ctxOf(d)) || !removalDue(d, r, now)) return persist();
    await persist();
    await this.mutate(d, id, 'unblock');
  }

  private async mutate(d: OwnerData, id: string, op: 'block' | 'unblock'): Promise<void> {
    if (!this.mayAct(d)) return;
    const s = d.sched;
    const now = this.d.clock.now();
    const intent: Intent = {
      id: randomId(),
      target: id,
      op,
      before: op === 'block' ? 'not_blocking' : 'blocking',
      at: now,
      phase: s.phase,
    };
    s.lastMutationAt = now;
    if (s.phase === 'maintenance') s.maint.push(now);
    d.intent = intent;
    try {
      await this.store.saveIntent(d);
      await this.store.saveSched(d);
    } catch (e) {
      d.intent = null;
      await this.store.saveIntent(d).catch(() => undefined);
      throw new StorageFailure(`before sending ${op}: ${e instanceof Error ? e.message : String(e)}`);
    }

    const res = op === 'block' ? await this.d.x.block(id) : await this.d.x.unblock(id);
    const at = this.d.clock.now();
    const ownerChanged = readSession(this.d.cookies()).ownerId !== d.owner;
    const label = handle(d, id);

    let outcome: Outcome | null = null;
    if (res.ok) {
      onAnswered(s, true);
      outcome = { kind: 'confirmed', at };
    } else {
      const e = res.error;
      if (e.kind === 'rate_limit') {
        outcome = { kind: 'not_applied', at, reason: 'rate limited' };
        const eff = onRateLimited(s, e.rate, at, { phase: intent.phase, isWrite: true, what: op });
        addLog(
          d,
          at,
          `${s.cooldown?.reason ?? 'Rate limited'}${eff.widened ? `; spacing is now ${fmtDuration(s.spacingMs)}` : ''}.`,
        );
        if (eff.stop) this.setStop(d, eff.stop);
      } else if (e.kind === 'gone') {
        onAnswered(s, true);
        const code = e.codes.find((c) => c === 50 || c === 17 || c === 63);
        outcome = { kind: 'gone', at, ...(code !== undefined ? { code } : {}) };
      } else if (e.kind === 'transient') {
        return this.afterTransient(d, intent, e, ownerChanged);
      } else {
        this.setStop(d, { code: STOP_FOR[e.kind], message: `${op} ${label}: ${e.message}`, at });
        if (!e.maybeApplied) outcome = { kind: 'not_applied', at, reason: e.message };
      }
    }

    if (ownerChanged) {
      this.setStop(d, {
        code: 'owner_changed',
        message: `The signed-in X account changed while the ${op} of ${label} was in flight.`,
        at,
      });
      this.halt(
        'owner_changed',
        'The signed-in X account changed during a request. This tab stopped; reload the page.',
      );
      if (outcome?.kind === 'confirmed') {
        // Not recorded as a plain confirmation: whose block this is cannot be known.
        applyOutcome(d, intent, outcome, { ownerChanged: true });
        d.intent = null;
        addLog(d, at, `${op} of ${label} answered after the account changed; recorded as uncertain.`);
        outcome = null;
      }
    }

    if (!outcome) {
      // No answer we can trust (or already handled): the intent stays open for a re-check.
      await this.save(async () => {
        await this.store.saveTargets(d);
        await this.store.saveSched(d);
        await this.store.saveIntent(d);
        await this.store.saveLog(d);
      });
      return;
    }
    await this.save(async () => {
      d.intent = { ...intent, outcome };
      await this.store.saveIntent(d);
      await this.store.saveSched(d);
      const st = applyOutcome(d, intent, outcome);
      addLog(d, at, describeOutcome(op, label, outcome, st));
      await this.store.saveTargets(d);
      d.intent = null;
      await this.store.saveIntent(d);
      await this.store.saveLog(d);
    });
  }

  /** Network error, timeout or 5xx on a write: re-check before processing another account. */
  private async afterTransient(d: OwnerData, intent: Intent, e: XFail, ownerChanged: boolean): Promise<void> {
    const s = d.sched;
    const label = handle(d, intent.target);
    if (!ownerChanged) {
      const read = await this.d.x.lookup([intent.target]);
      const now = this.d.clock.now();
      if (this.ownerMoved(d)) {
        addLog(d, now, `${intent.op} ${label}: ${e.message}. The account changed during the re-check; it stays open.`);
      } else if (read.ok) {
        const result = reconcileIntent(d, intent, read.value.get(intent.target), now);
        addLog(d, now, `${intent.op} ${label}: ${e.message}. Re-checked: ${result}.`);
        d.intent = null;
      } else {
        addLog(d, now, `${intent.op} ${label}: ${e.message}. The re-check failed too; it will be retried first.`);
        if (read.error.kind !== 'transient') this.readFailed(d, read.error, now, `Re-check of ${label}`);
      }
    } else {
      this.setStop(d, {
        code: 'owner_changed',
        message: `The signed-in X account changed while the ${intent.op} of ${label} was in flight.`,
        at: this.d.clock.now(),
      });
      this.halt(
        'owner_changed',
        'The signed-in X account changed during a request. This tab stopped; reload the page.',
      );
    }
    if (intent.op === 'block' && !d.intent) {
      // A successful read settled this target. Other accounts keep their normal spacing.
      onAnswered(s, false);
    } else {
      const w = onTransient(s, this.d.clock.now());
      addLog(d, this.d.clock.now(), `Retrying after ${fmtDuration(w)}.`);
    }
    await this.save(async () => {
      await this.store.saveTargets(d);
      await this.store.saveSched(d);
      await this.store.saveIntent(d);
      await this.store.saveLog(d);
    });
  }

  private async completeJob(d: OwnerData, now: number): Promise<void> {
    const s = d.sched;
    const job = s.job;
    if (job) s.job = { ...job, completedAt: now };
    s.phase = 'maintenance';
    d.job = null;
    const text = job
      ? `Catch-up complete. Processed ${job.total} accounts in ${fmtDuration(now - job.startedAt)}.`
      : 'Catch-up complete.';
    addLog(d, now, text);
    await this.save(async () => {
      await this.store.saveSched(d);
      await this.store.saveJob(d);
      await this.store.saveLog(d);
    });
    this.notify('Clankwall: catch-up complete', text);
  }

  /* ---------------------------------------------------------------- */
  /* Commands                                                          */
  /* ---------------------------------------------------------------- */

  private command(
    fn: (d: OwnerData, now: number) => Promise<CommandResult>,
    opts: { needData?: boolean } = {},
  ): Promise<CommandResult> {
    return this.exclusive(async () => {
      try {
        if (this.halted) return { ok: false, message: this.halted.message };
        const owner = this.session();
        if (!owner) return { ok: false, message: this.blocked?.message ?? 'Not available here.' };
        if (this.role !== 'leader') return READ_ONLY;
        if (!this.data && opts.needData !== false) return { ok: false, message: 'State is not loaded (yet).' };
        return await fn(this.data!, this.d.clock.now());
      } catch (e) {
        // A command only throws when reading or writing storage failed, possibly partway
        // through its writes. Same rule as save(): a storage failure stops this tab.
        this.data = null;
        const msg = e instanceof Error ? e.message : String(e);
        this.halt(
          'storage',
          `Saving state failed during a panel command (${msg}). Nothing more is sent from this tab; reload it.`,
        );
        return { ok: false, message: msg };
      } finally {
        this.publish();
        this.wake();
      }
    });
  }

  private async saveSettings(d: OwnerData, now: number, log?: string): Promise<void> {
    if (log) addLog(d, now, log);
    await this.store.saveMeta(d);
    await this.store.saveLog(d);
  }

  private async enableTime(d: OwnerData, now: number): Promise<number> {
    const pause = Math.max(this.pauseAt, await this.store.readPause(d.owner));
    return Math.max(now, pause + 1);
  }

  /** Setup → catch-up: one job over every eligible listed account. */
  startCatchup(): Promise<CommandResult> {
    return this.command(async (d, now) => {
      if (d.sched.phase !== 'setup' || d.sched.stop || d.intent)
        return { ok: false, message: 'Cannot start right now.' };
      if (!d.feed.accepted?.levels || isStale(d, now)) return { ok: false, message: 'Refresh the blocklist first.' };
      const ids = queuedBlocks(d, ctxOf(d), false);
      await this.startJob(d, now, 'initial', ids);
      d.meta.settings.enabled = true;
      d.meta.settings.enabledAt = await this.enableTime(d, now);
      await this.saveSettings(d, now);
      return {
        ok: true,
        message: `Catch-up started: ${ids.length} accounts, one at a time, starting ${RATES.catchupSpacingMs / 1000} seconds apart.`,
      };
    });
  }

  private async startJob(d: OwnerData, now: number, kind: 'initial' | 'backlog', ids: string[]): Promise<void> {
    const s = d.sched;
    const id = randomId();
    d.job = { id, ids };
    s.job = { id, kind, startedAt: now, total: ids.length };
    s.phase = 'catchup';
    s.spacingMs = RATES.catchupSpacingMs;
    s.spacingBase = RATES.catchupSpacingMs;
    addLog(d, now, `${kind === 'initial' ? 'Catch-up' : 'Backlog catch-up'} job started for ${ids.length} accounts.`);
    await this.store.saveJob(d);
    await this.store.saveSched(d);
    await this.store.saveLog(d);
  }

  /** Maintenance → catch-up for a large backlog (offered, never automatic). */
  processAsCatchup(): Promise<CommandResult> {
    return this.command(async (d, now) => {
      const s = d.sched;
      if (
        s.phase !== 'maintenance' ||
        s.stop ||
        !d.meta.settings.enabled ||
        now < Math.max(s.cooldown?.until ?? 0, s.backoff?.until ?? 0)
      )
        return { ok: false, message: 'Only available in maintenance.' };
      if (!d.feed.accepted?.levels || isStale(d, now))
        return { ok: false, message: 'The list is not fresh; refresh it first.' };
      if (d.intent) return { ok: false, message: 'A request is still being checked.' };
      const ids = queuedBlocks(d, ctxOf(d), false);
      if (!ids.length) return { ok: false, message: 'Nothing is waiting to be blocked.' };
      if (ids.length <= MAINTENANCE.catchupOfferBacklog) {
        return { ok: false, message: `Offered when more than ${MAINTENANCE.catchupOfferBacklog} accounts wait.` };
      }
      await this.startJob(d, now, 'backlog', ids);
      return {
        ok: true,
        message: `Processing ${ids.length} waiting accounts under catch-up pacing; maintenance resumes afterwards.`,
      };
    });
  }

  /** Any tab: stop sending new requests (an in-flight request finishes). */
  async pause(): Promise<CommandResult> {
    const owner = this.owner ?? readSession(this.d.cookies()).ownerId;
    if (!owner) return { ok: false, message: 'No signed-in account.' };
    const now = this.d.clock.now();
    this.pauseAt = now;
    try {
      await this.store.writePause(owner, now);
    } catch (e) {
      return {
        ok: false,
        message: `Paused in this tab only; saving the pause failed (${e instanceof Error ? e.message : String(e)}).`,
      };
    }
    this.wake();
    return { ok: true, message: 'Paused. A request already in flight finishes; nothing new is sent.' };
  }

  resume(): Promise<CommandResult> {
    return this.command(async (d, now) => {
      if (d.sched.phase === 'setup') return { ok: false, message: 'Use Start blocking first.' };
      if (d.sched.stop)
        return { ok: false, message: 'Automation is stopped; read the reason and clear the stop first.' };
      d.meta.settings.enabled = true;
      d.meta.settings.enabledAt = await this.enableTime(d, now);
      await this.saveSettings(d, now, 'Resumed.');
      return { ok: true, message: 'Resumed.' };
    });
  }

  setAutoRemoval(on: boolean): Promise<CommandResult> {
    return this.command(async (d, now) => {
      d.meta.settings.autoRemoval = on;
      await this.saveSettings(d, now, on ? 'Automatic unblocking on.' : 'Automatic unblocking off.');
      return {
        ok: true,
        message: on
          ? 'Automatic unblocking on.'
          : 'Automatic unblocking off: script-owned blocks stay when accounts leave the list.',
      };
    });
  }

  /** Download the list now (does not touch X cooldowns). */
  refreshNow(): Promise<CommandResult> {
    return this.command(async (d, now) => {
      const last = d.feed.lastAttemptAt ?? 0;
      if (now - last < FEED.manualRefreshMinGapMs) {
        return {
          ok: false,
          message: `The list was fetched ${fmtDuration(now - last)} ago; try again in ${fmtDuration(last + FEED.manualRefreshMinGapMs - now)}.`,
        };
      }
      this.manualRefresh = true;
      return { ok: true, message: 'Refreshing the list.' };
    });
  }

  clearStop(): Promise<CommandResult> {
    return this.command(async (d, now) => {
      const stop = d.sched.stop;
      if (!stop) return { ok: false, message: 'Nothing is stopped.' };
      delete d.sched.stop;
      d.sched.rl.firstAfter = 0;
      addLog(d, now, `Stop cleared by you (${stop.code}). Cooldowns and limits still apply.`);
      await this.store.saveSched(d);
      await this.store.saveLog(d);
      return { ok: true, message: 'Stop cleared. Cooldowns and limits still apply.' };
    });
  }

  /**
   * `shown` is the list as the editor last displayed it. IDs added since then
   * (the engine appends to "Always allow" on its own) are kept, not overwritten.
   */
  private setList(which: 'allow' | 'keep', text: string, shown?: string[]): Promise<CommandResult> {
    return this.command(async (d, now) => {
      const { ids, invalid } = parseIdList(text);
      if (invalid.length)
        return {
          ok: false,
          message: `Not numeric account IDs: ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? '…' : ''}`,
        };
      if (shown) {
        const seen = new Set([...shown, ...ids]);
        for (const id of d.meta.settings[which]) if (!seen.has(id)) ids.push(id);
      }
      d.meta.settings[which] = ids;
      await this.saveSettings(
        d,
        now,
        `${which === 'allow' ? '“Always allow”' : '“Keep blocked”'} list set to ${ids.length} account(s).`,
      );
      return { ok: true, message: `Saved ${ids.length} account(s).` };
    });
  }

  setAllow = (text: string, shown?: string[]) => this.setList('allow', text, shown);
  setKeep = (text: string, shown?: string[]) => this.setList('keep', text, shown);

  /** Re-queue held targets. */
  retryFailed(): Promise<CommandResult> {
    return this.command(async (d, now) => {
      const ids = retryable(d, ctxOf(d));
      for (const id of ids) d.update(id, {}, ['hold', 'f', 'c', 'n']);
      const held = ids.length;
      if (!held) return { ok: false, message: 'Nothing to re-check.' };
      addLog(d, now, `Re-queued ${held} held account(s); each is read again before any block.`);
      await this.store.saveTargets(d);
      await this.store.saveLog(d);
      return { ok: true, message: `Re-queued ${held} account(s).` };
    });
  }

  /** Any tab: plain JSON export of the loaded state. */
  async exportData(): Promise<CommandResult> {
    const d = this.data;
    if (!d) return { ok: false, message: 'Nothing loaded to export. “Raw state” exports damaged state as stored.' };
    try {
      return { ok: true, message: 'Exported.', data: buildExport(d, this.d.clock.now()) };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Current state, or a stand-in carrying the readable rate accounting when stored state is damaged. */
  private async currentForReplace(owner: string, now: number): Promise<OwnerData | null> {
    if (this.data) return this.data;
    const sched = await this.store.readSched(owner);
    return sched ? new OwnerData(owner, newMeta(owner, now), newFeed(), sched) : null;
  }

  /** An unanswered block or unblock must be reconciled before state is replaced, even when the rest is unreadable. */
  private async openIntent(owner: string): Promise<CommandResult | null> {
    if (!this.data?.intent && (await this.d.kv.get(KEYS.intent(owner))) === undefined) return null;
    return {
      ok: false,
      message: 'A request to X is still unresolved. It is re-checked first; try again once that is done.',
    };
  }

  importData(text: string): Promise<CommandResult> {
    return this.command(
      async (_d, now) => {
        const owner = this.owner!;
        const open = await this.openIntent(owner);
        if (open) return open;
        const f = parseImport(text, owner);
        if (typeof f === 'string') return { ok: false, message: f };
        const next = applyImport(await this.currentForReplace(owner, now), f, now);
        addLog(
          next,
          now,
          `Imported an export from ${new Date(f.exportedAt).toISOString()}. Paused; rate accounting kept the stricter values.`,
        );
        await this.store.replace(next);
        this.data = next;
        this.problems = [];
        return { ok: true, message: 'Imported. Automation is paused; check the panel, then resume.' };
      },
      { needData: false },
    );
  }

  resetState(): Promise<CommandResult> {
    return this.command(
      async (_d, now) => {
        const owner = this.owner!;
        const open = await this.openIntent(owner);
        if (open) return open;
        const next = freshState(owner, await this.currentForReplace(owner, now), now);
        addLog(
          next,
          now,
          'State reset. Cooldowns and rate accounting were kept. Blocks made earlier now count as pre-existing and are never undone automatically.',
        );
        await this.store.replace(next);
        this.data = next;
        this.problems = [];
        return { ok: true, message: 'Reset. Automation is paused.' };
      },
      { needData: false },
    );
  }

  /** Any tab: the stored strings of this account (for diagnosing damaged state). */
  async rawState(): Promise<CommandResult> {
    const owner = this.owner;
    if (!owner) return { ok: false, message: 'No signed-in account.' };
    return { ok: true, message: 'Raw state.', data: JSON.stringify(await this.store.raw(owner), null, 1) };
  }
}

function describeOutcome(op: 'block' | 'unblock', label: string, o: Outcome, st: string | null): string {
  if (o.kind === 'confirmed') {
    if (op === 'block') return `Blocked ${label}.`;
    return `Unblocked ${label} (left the list more than 72 hours ago).`;
  }
  if (o.kind === 'gone')
    return `${label}: account not found or suspended${o.code ? ` (code ${o.code})` : ''}; record closed.`;
  return `${op} ${label} not applied: ${o.reason} (${st ?? 'no record'}).`;
}
