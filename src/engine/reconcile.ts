/**
 * Pure state transitions over OwnerData: applying a list snapshot, batch
 * classification, write outcomes, crash reconciliation and the eligibility
 * rules for blocking and unblocking.
 */
import { FEED, RATES, REMOVAL, STORAGE } from '../config.ts';
import type { FeedList } from '../feed/download.ts';
import type { OwnerData } from '../storage/store.ts';
import type { FeedSnapshotInfo, Intent, Outcome, Status, TargetRec } from '../types.ts';
import type { Relationship } from '../x/client.ts';

export function addLog(d: OwnerData, at: number, text: string): void {
  d.log.push({ at, text: text.slice(0, 1000) });
  if (d.log.length > STORAGE.logKeep) d.log.splice(0, d.log.length - STORAGE.logKeep);
}

/** Both sources have validated. Apply membership changes at the same time. */
export function applyList(d: OwnerData, feed: FeedList, now: number): void {
  const { added, removed } = acceptAccounts(d, feed.accounts, feed.fetchedAt);
  d.feed.lastAttemptAt = now;
  d.feed.failures = 0;
  delete d.feed.lastError;
  d.feed.nextAt = now + FEED.refreshIntervalMs;
  const info: FeedSnapshotInfo = {
    snapshot: feed.snapshot,
    total: feed.total,
    fetchedAt: feed.fetchedAt,
    source: feed.source,
    added,
    removed,
  };
  if (feed.etag) info.etag = feed.etag;
  if (feed.levels) info.levels = feed.levels;
  d.feed.accepted = info;
  d.feed.lastSuccessAt = feed.fetchedAt;
  addLog(d, now, `List updated · ${feed.total} accounts (+${added} / −${removed})`);
}

/** 304 Not Modified: a successful refresh of the accepted snapshot. */
export function applyUnchanged(d: OwnerData, now: number, fetchedAt: number): void {
  d.feed.lastAttemptAt = now;
  d.feed.lastSuccessAt = fetchedAt;
  d.feed.failures = 0;
  delete d.feed.lastError;
  d.feed.nextAt = now + FEED.refreshIntervalMs;
  addLog(d, now, 'List unchanged.');
}

export function applyFeedFailure(d: OwnerData, now: number, message: string): void {
  d.feed.lastAttemptAt = now;
  d.feed.failures += 1;
  d.feed.lastError = message.slice(0, 1000);
  const ladder = FEED.retryBackoffMs;
  d.feed.nextAt = now + ladder[Math.min(d.feed.failures, ladder.length) - 1]!;
  addLog(d, now, `List refresh failed (${d.feed.failures}×): ${message}`);
}

/** Make `accounts` the accepted membership (time = fetch time of the snapshot). */
function acceptAccounts(d: OwnerData, accounts: FeedList['accounts'], at: number) {
  const next = new Set<string>();
  let added = 0;
  let removed = 0;
  for (const { id, username: handle } of accounts) {
    next.add(id);
    const r = d.targets.get(id);
    if (!r?.in) added++;
    if (!r) {
      const rec: TargetRec = { s: 'pending', in: true, at };
      if (handle) rec.h = handle;
      d.put(id, rec);
      continue;
    }
    const patch: Partial<TargetRec> = {};
    const remove: (keyof TargetRec)[] = [];
    if (handle && r.h !== handle) patch.h = handle;
    if (!r.in) {
      patch.in = true;
      remove.push('ms');
      // Re-added: closed records start over as new additions.
      if (r.s === 'gone' || r.s === 'unblocked') {
        patch.s = 'pending';
        patch.at = at;
        remove.push('c', 'f', 'hold', 'n');
      }
    }
    if (Object.keys(patch).length || remove.length) d.update(id, patch, remove);
  }
  for (const [id, r] of d.targets) {
    if (r.in && !next.has(id)) {
      removed++;
      d.update(id, { in: false, ms: at });
    }
  }
  return { added, removed };
}

export function isStale(d: OwnerData, now: number): boolean {
  return !d.feed.lastSuccessAt || now - d.feed.lastSuccessAt > FEED.staleAfterMs;
}

/* ------------------------------------------------------------------ */
/* Eligibility                                                         */
/* ------------------------------------------------------------------ */

export interface Ctx {
  allow: Set<string>;
  keep: Set<string>;
}

export function ctxOf(d: OwnerData): Ctx {
  return { allow: new Set(d.meta.settings.allow), keep: new Set(d.meta.settings.keep) };
}

/** Queued for a block: listed, no override, not held, not the account itself. */
function blockEligible(d: OwnerData, id: string, r: TargetRec, ctx: Ctx): boolean {
  if (r.s !== 'pending' || !r.in || r.hold) return false;
  if (id === d.owner || ctx.allow.has(id)) return false;
  return true;
}

export function freshlyClassified(r: TargetRec, now: number): boolean {
  return r.c !== undefined && now - r.c <= RATES.batchMaxAgeMs;
}

/** Script-owned block that left the list: will be unblocked after the grace period. */
export function removalCandidate(d: OwnerData, id: string, r: TargetRec, ctx: Ctx): boolean {
  return (
    r.s === 'blocked' &&
    !r.in &&
    r.ms !== undefined &&
    !r.hold &&
    d.meta.settings.autoRemoval &&
    !ctx.keep.has(id) &&
    id !== d.owner
  );
}

/** The grace period has passed by wall clock (a fresh refresh may still be needed). */
export function removalMatured(r: TargetRec, now: number): boolean {
  return r.ms !== undefined && now - r.ms >= REMOVAL.graceMs;
}

/**
 * The single removal rule: absent from every successful refresh for at least
 * 72 hours, and the unblock runs within 30 minutes of a successful refresh
 * that still shows the account absent.
 */
export function removalDue(d: OwnerData, r: TargetRec, now: number): boolean {
  const last = d.feed.lastSuccessAt;
  if (r.ms === undefined || last === undefined || d.feed.failures > 0 || !d.feed.accepted?.levels) return false;
  return last - r.ms >= REMOVAL.graceMs && now - last <= REMOVAL.freshRefreshMs;
}

/** Eligible pending IDs: job order in catch-up, record order otherwise. */
export function queuedBlocks(d: OwnerData, ctx: Ctx, onlyJob: boolean): string[] {
  const out: string[] = [];
  const src = onlyJob && d.job ? d.job.ids : d.targets.keys();
  for (const id of src) {
    const r = d.targets.get(id);
    if (r && blockEligible(d, id, r, ctx)) out.push(id);
  }
  return out;
}

/** Job targets still waiting (not completed, skipped, removed or deferred). */
export function jobRemaining(d: OwnerData, ctx: Ctx): number {
  if (!d.job) return 0;
  let n = 0;
  for (const id of d.job.ids) {
    const r = d.targets.get(id);
    if (r && blockEligible(d, id, r, ctx)) n++;
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* Classification and outcomes                                        */
/* ------------------------------------------------------------------ */

interface BatchResult {
  blockable: number;
  preexisting: number;
  gone: number;
}

/**
 * One friendships/lookup batch: blocking → pre-existing, absent → gone,
 * otherwise blockable, including accounts the owner follows.
 */
export function classifyBatch(d: OwnerData, ids: string[], rels: Map<string, Relationship>, now: number): BatchResult {
  const res: BatchResult = { blockable: 0, preexisting: 0, gone: 0 };
  for (const id of ids) {
    const r = d.targets.get(id);
    if (!r || r.s !== 'pending') continue;
    const rel = rels.get(id);
    const h = rel?.screenName ? { h: rel.screenName } : {};
    if (!rel) {
      d.update(id, { s: 'gone', at: now, n: 'not returned by X (deleted, suspended or deactivated)' }, ['c', 'f']);
      res.gone++;
    } else if (rel.blocking) {
      d.update(id, { s: 'preexisting', at: now, ...h, n: 'already blocked before this script acted' }, ['c', 'f']);
      res.preexisting++;
    } else {
      d.update(id, { c: now, ...h });
      res.blockable++;
    }
  }
  return res;
}

/** Count a failed attempt; three failures hold the target for review. */
function countFailure(d: OwnerData, id: string, note: string): boolean {
  const r = d.targets.get(id);
  if (!r) return false;
  const f = (r.f ?? 0) + 1;
  const hold = f >= RATES.maxTargetFailures;
  d.update(id, { f, n: note.slice(0, 300), ...(hold ? { hold: true } : {}) });
  return hold;
}

/** Apply a recorded outcome to the target. Idempotent (recovery may apply it twice). */
export function applyOutcome(
  d: OwnerData,
  intent: Intent,
  outcome: Outcome,
  opts: { ownerChanged?: boolean } = {},
): Status | null {
  const r = d.targets.get(intent.target);
  if (!r) return null;
  const id = intent.target;
  const at = outcome.at;
  if (intent.op === 'block') {
    if (outcome.kind === 'confirmed') {
      if (opts.ownerChanged) {
        d.update(id, { s: 'uncertain', at, n: 'the signed-in account changed while the block was in flight' }, [
          'c',
          'f',
          'hold',
        ]);
        return 'uncertain';
      }
      if (r.s === 'blocked') return 'blocked';
      d.update(id, { s: 'blocked', at }, ['c', 'f', 'hold', 'n']);
      return 'blocked';
    }
    if (outcome.kind === 'gone') {
      d.update(
        id,
        { s: 'gone', at, n: `X: account not found or suspended${outcome.code ? ` (code ${outcome.code})` : ''}` },
        ['c', 'f'],
      );
      return 'gone';
    }
    d.update(id, { n: `not blocked: ${outcome.reason}` });
    return 'pending';
  }
  // unblock
  if (outcome.kind === 'confirmed') {
    if (opts.ownerChanged) {
      d.update(id, { hold: true, n: 'the signed-in account changed while the unblock was in flight' }, ['f']);
      return r.s;
    }
    d.update(id, { s: 'unblocked', at, n: 'unblocked after leaving the list' }, ['c', 'f', 'hold']);
    return 'unblocked';
  }
  if (outcome.kind === 'gone') {
    d.update(id, { s: 'gone', at, n: 'gone or suspended at unblock time; record closed' }, ['c', 'f']);
    return 'gone';
  }
  d.update(id, { n: `not unblocked: ${outcome.reason}` });
  return r.s;
}

/**
 * Resolve an intent that has no recorded answer (timeout or crash) from one
 * relationship read. A block that appeared after an unconfirmed request has
 * uncertain ownership and is never undone automatically.
 */
export function reconcileIntent(d: OwnerData, intent: Intent, rel: Relationship | undefined, now: number): string {
  const id = intent.target;
  if (!d.targets.has(id)) return 'record missing';
  if (!rel) {
    applyOutcome(d, intent, { kind: 'gone', at: now });
    return 'account no longer exists';
  }
  if (intent.op === 'block') {
    if (rel.blocking) {
      d.update(
        id,
        { s: 'uncertain', at: now, n: 'blocked after a request without a clear answer; ownership unconfirmed' },
        ['c', 'f', 'hold'],
      );
      return 'blocked, ownership uncertain';
    }
    d.update(id, { hold: true, f: 1, n: 'Block failed. Ready to retry.' }, ['c']);
    return 'not blocked. Ready to retry';
  }
  if (!rel.blocking) {
    d.update(id, { s: 'unblocked', at: now, n: 'unblocked (confirmed by a later read)' }, ['c', 'f', 'hold']);
    return 'unblocked';
  }
  const held = countFailure(d, id, 'an unblock request got no clear answer and was not applied');
  return held ? 'still blocked; ready to retry' : 'still blocked; will retry';
}

/* ------------------------------------------------------------------ */
/* Counts                                                              */
/* ------------------------------------------------------------------ */

/**
 * Earlier versions skipped accounts the user follows. Those records are queued
 * again (unclassified, so each is read once more before any block).
 */
export function requeueFollowed(d: OwnerData, now: number): number {
  let n = 0;
  for (const [id, r] of [...d.targets]) {
    if (r.s !== 'following') continue;
    d.update(id, { s: 'pending', at: now }, ['c', 'f', 'n']);
    n++;
  }
  return n;
}

/** Retry only failed operations that are still eligible, never an ownership hold. */
export function retryable(d: OwnerData, ctx: Ctx): string[] {
  const ids: string[] = [];
  for (const [id, r] of d.targets) {
    if (!r.hold || !r.f) continue;
    const released = { ...r, hold: false };
    if (blockEligible(d, id, released, ctx) || removalCandidate(d, id, released, ctx)) ids.push(id);
  }
  return ids;
}
