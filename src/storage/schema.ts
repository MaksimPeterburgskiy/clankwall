/**
 * Defaults and strict validators for every persisted record. A value that
 * does not validate is treated as corrupt: the engine stops instead of
 * guessing (and never infers ownership from damaged data).
 */
import { RATES } from '../config.ts';
import {
  STATUSES,
  type FeedSnapshotInfo,
  type FeedState,
  type Intent,
  type JobIds,
  type LogEntry,
  type Meta,
  type Outcome,
  type Sched,
  type Settings,
  type TargetRec,
} from '../types.ts';
import { isNumericId } from '../util/ids.ts';

function defaultSettings(): Settings {
  return { enabled: false, enabledAt: 0, autoRemoval: true, allow: [], keep: [] };
}

export function newMeta(owner: string, now: number): Meta {
  return { v: 2, owner, createdAt: now, provenance: 'fresh', settings: defaultSettings() };
}

export function newFeed(): FeedState {
  return { failures: 0, nextAt: 0 };
}

export function newSched(): Sched {
  return {
    phase: 'setup',
    spacingMs: RATES.catchupSpacingMs,
    spacingBase: RATES.catchupSpacingMs,
    maint: [],
    maintRateLimits: [],
    rl: { streak: 0, afterCooldown: false, firstAfter: 0 },
  };
}

/* ---------------------------------------------------------------- */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isInt = (v: unknown, max = 1e9): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
const isStr = (v: unknown, max = 500): v is string => typeof v === 'string' && v.length <= max;
const opt = (v: unknown, check: (x: unknown) => boolean) => v === undefined || check(v);
const isIdList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isNumericId);
const isTimes = (v: unknown): v is number[] => Array.isArray(v) && v.every(isTime);

class Invalid extends Error {}
function need(cond: boolean, what: string): asserts cond {
  if (!cond) throw new Invalid(what);
}

/** Run a validator; returns an error message or null. */
export function check(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    if (e instanceof Invalid) return e.message;
    throw e;
  }
}

function assertSettings(s: unknown): asserts s is Settings {
  need(isObj(s), 'settings');
  need(typeof s.enabled === 'boolean' && isTime(s.enabledAt), 'settings.enabled');
  need(opt(s.dryRun, (v) => typeof v === 'boolean') && typeof s.autoRemoval === 'boolean', 'settings flags');
  need(isIdList(s.allow) && isIdList(s.keep), 'settings lists');
}

export function assertMeta(m: unknown, owner: string): asserts m is Meta {
  need(isObj(m) && m.v === 2, 'meta version');
  need(m.owner === owner, 'meta owner does not match the signed-in account');
  need(isTime(m.createdAt), 'meta.createdAt');
  need(m.provenance === 'fresh' || m.provenance === 'imported', 'meta.provenance');
  assertSettings(m.settings);
}

function assertSnapshotInfo(v: unknown, what: string): asserts v is FeedSnapshotInfo {
  need(isObj(v), what);
  need(isStr(v.snapshot, 128) && v.snapshot.length > 0, `${what}.snapshot`);
  need(
    opt(v.etag, (x) => isStr(x, 210)),
    `${what}.etag`,
  );
  need(isInt(v.total) && isTime(v.fetchedAt) && isInt(v.added) && isInt(v.removed), `${what} counts`);
  if (v.levels !== undefined) {
    const l = v.levels;
    need(
      isObj(l) && isInt(l.confirmed, v.total) && l.confirmed > 0 && isInt(l.extra, l.confirmed),
      `${what}.levels counts`,
    );
    need(
      opt(l.etag, (x) => isStr(x, 210)),
      `${what}.levels.etag`,
    );
  }
  need(v.source === 'export' || v.source === 'paged', `${what}.source`);
}

export function assertFeed(f: unknown): asserts f is FeedState {
  need(isObj(f), 'feed');
  if (f.accepted !== undefined) assertSnapshotInfo(f.accepted, 'feed.accepted');
  need(opt(f.lastSuccessAt, isTime) && opt(f.lastAttemptAt, isTime), 'feed times');
  need(isInt(f.failures) && isTime(f.nextAt), 'feed schedule');
  need(
    opt(f.lastError, (x) => isStr(x, 1000)),
    'feed.lastError',
  );
}

export function assertSched(s: unknown): asserts s is Sched {
  need(isObj(s), 'sched');
  need(s.phase === 'setup' || s.phase === 'catchup' || s.phase === 'maintenance', 'sched.phase');
  if (s.job !== undefined) {
    const j = s.job;
    need(isObj(j) && isStr(j.id, 64) && (j.kind === 'initial' || j.kind === 'backlog'), 'sched.job');
    need(isTime(j.startedAt) && isInt(j.total) && opt(j.completedAt, isTime), 'sched.job times');
  }
  need(isInt(s.spacingMs, 24 * 3600_000) && s.spacingMs >= 1000, 'sched.spacingMs');
  need(
    opt(s.spacingBase, (x) => isInt(x, 24 * 3600_000) && x >= 1000),
    'sched.spacingBase',
  );
  need(opt(s.lastMutationAt, isTime), 'sched last action');
  need(isTimes(s.maint) && isTimes(s.maintRateLimits), 'sched history');
  if (s.cooldown !== undefined)
    need(isObj(s.cooldown) && isTime(s.cooldown.until) && isStr(s.cooldown.reason), 'sched.cooldown');
  need(
    isObj(s.rl) &&
      isInt(s.rl.streak) &&
      typeof s.rl.afterCooldown === 'boolean' &&
      isInt(s.rl.firstAfter) &&
      (s.rl.kind === undefined || s.rl.kind === 'read' || s.rl.kind === 'write'),
    'sched.rl',
  );
  if (s.backoff !== undefined)
    need(isObj(s.backoff) && isTime(s.backoff.until) && isInt(s.backoff.count), 'sched.backoff');
  if (s.stop !== undefined)
    need(isObj(s.stop) && isStr(s.stop.code, 40) && isStr(s.stop.message, 2000) && isTime(s.stop.at), 'sched.stop');
  need(opt(s.lastReadAt, isTime), 'sched flags');
}

function assertOutcome(o: unknown): asserts o is Outcome {
  need(isObj(o) && isTime(o.at), 'intent.outcome');
  need(
    o.kind === 'confirmed' || o.kind === 'gone' || (o.kind === 'not_applied' && isStr(o.reason)),
    'intent.outcome.kind',
  );
}

export function assertIntent(i: unknown): asserts i is Intent {
  need(isObj(i) && isStr(i.id, 64) && isNumericId(i.target), 'intent');
  need(i.op === 'block' || i.op === 'unblock', 'intent.op');
  need(i.before === 'not_blocking' || i.before === 'blocking', 'intent.before');
  need(isTime(i.at) && (i.phase === 'setup' || i.phase === 'catchup' || i.phase === 'maintenance'), 'intent.at');
  if (i.outcome !== undefined) assertOutcome(i.outcome);
}

export function assertJob(j: unknown): asserts j is JobIds {
  need(isObj(j) && isStr(j.id, 64) && isIdList(j.ids), 'job');
}

function assertTarget(r: unknown, id: string): asserts r is TargetRec {
  need(isObj(r), `target ${id}`);
  need(STATUSES.includes(r.s as never) && typeof r.in === 'boolean' && isTime(r.at), `target ${id} status`);
  need(opt(r.h, (x) => isStr(x, 64)) && opt(r.n, (x) => isStr(x, 300)), `target ${id} text`);
  need(opt(r.ms, isTime) && opt(r.c, isTime) && opt(r.f, (x) => isInt(x, 1000)), `target ${id} times`);
  need(
    opt(r.hold, (x) => typeof x === 'boolean'),
    `target ${id} flags`,
  );
}

export function assertChunk(c: unknown): asserts c is { v: 2; t: Record<string, TargetRec> } {
  need(isObj(c) && c.v === 2 && isObj(c.t), 'chunk');
  for (const [id, rec] of Object.entries(c.t)) {
    need(isNumericId(id), `chunk id ${id.slice(0, 30)}`);
    assertTarget(rec, id);
  }
}

export function assertLog(l: unknown): asserts l is LogEntry[] {
  need(Array.isArray(l) && l.every((e) => isObj(e) && isTime(e.at) && isStr(e.text, 1000)), 'log');
}
