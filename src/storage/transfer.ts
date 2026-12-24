/**
 * Plain JSON export / import of one account's state.
 *
 * - An import must name the signed-in account, arrives paused, and never
 *   lowers rate accounting: cooldowns, backoff, maintenance attempts and
 *   rate-limit history keep whichever value is stricter.
 * - Nothing is signed. An imported file is trusted as-is, so only import
 *   files exported from this script.
 * - Exports are refused while a request is unresolved, so a file never
 *   carries an in-flight intent.
 */
import { DAY, RATES } from '../config.ts';
import { adoptSpacingDefault } from '../engine/rates.ts';
import type { FeedState, JobIds, LogEntry, Meta, Sched, TargetRec } from '../types.ts';
import {
  assertChunk,
  assertFeed,
  assertJob,
  assertLog,
  assertMeta,
  assertSched,
  check,
  newFeed,
  newMeta,
  newSched,
} from './schema.ts';
import { OwnerData } from './store.ts';

const EXPORT_FORMAT = 'clankwall-state';
const EXPORT_VERSION = 2;

interface ExportFile {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  exportedAt: number;
  owner: string;
  meta: Meta;
  feed: FeedState;
  sched: Sched;
  job: JobIds | null;
  log: LogEntry[];
  targets: Record<string, TargetRec>;
}

export function buildExport(d: OwnerData, now: number): string {
  if (d.intent) throw new Error('A request is still unresolved; export again once it is reconciled.');
  const targets: Record<string, TargetRec> = {};
  for (const [id, rec] of d.targets) targets[id] = rec;
  const file: ExportFile = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: now,
    owner: d.owner,
    meta: d.meta,
    feed: d.feed,
    sched: d.sched,
    job: d.job,
    log: d.log,
    targets,
  };
  return JSON.stringify(file, null, 1);
}

export function parseImport(text: string, owner: string): Omit<ExportFile, 'format' | 'version'> | string {
  let f: Partial<ExportFile> & Record<string, unknown>;
  try {
    f = JSON.parse(text) as typeof f;
  } catch {
    return 'The file is not valid JSON.';
  }
  if (!f || typeof f !== 'object' || (f.format !== EXPORT_FORMAT && f.format !== 'clankwall-blocker-state'))
    return 'The file is not a Clankwall export.';
  if (f.version !== EXPORT_VERSION) return `Unsupported export version ${String(f.version)}.`;
  if (f.owner !== owner) return 'This export belongs to a different X account.';
  if ('intent' in f) return 'The export contains an unresolved request and cannot be imported.';
  const problem =
    check(() => assertMeta(f.meta, owner)) ??
    check(() => assertFeed(f.feed)) ??
    check(() => assertSched(f.sched)) ??
    (f.job === null ? null : check(() => assertJob(f.job))) ??
    check(() => assertLog(f.log)) ??
    check(() => assertChunk({ v: 2, t: f.targets }));
  if (problem) return `The export is invalid: ${problem}.`;
  if (typeof f.exportedAt !== 'number') return 'The export is invalid: exportedAt.';
  const sched = f.sched!;
  if (sched.job && sched.job.completedAt === undefined && (!f.job || f.job.id !== sched.job.id)) {
    return 'The export is invalid: the running job has no matching target list.';
  }
  return {
    exportedAt: f.exportedAt,
    owner,
    meta: f.meta!,
    feed: f.feed!,
    sched,
    job: f.job ?? null,
    log: f.log!,
    targets: f.targets!,
  };
}

const later = <T extends { until: number }>(a: T | undefined, b: T | undefined, now: number): T | undefined => {
  const live = [a, b].filter((x): x is T => !!x && x.until > now);
  return live.sort((x, y) => y.until - x.until)[0];
};

const union = (a: number[], b: number[], since: number) =>
  [...new Set([...a, ...b])].filter((t) => t >= since).sort((x, y) => x - y);

/** Keep the stricter of two schedulers' rate accounting on top of `base`. */
function keepStricterRates(base: Sched, cur: Sched | undefined, now: number): Sched {
  const s = structuredClone(base);
  if (!cur) return s;
  const cooldown = later(cur.cooldown, s.cooldown, now);
  if (cooldown) s.cooldown = cooldown;
  else delete s.cooldown;
  const backoff = later(cur.backoff, s.backoff, now);
  if (backoff) s.backoff = backoff;
  else delete s.backoff;
  s.maint = union(cur.maint, s.maint, now - DAY);
  s.maintRateLimits = union(cur.maintRateLimits, s.maintRateLimits, now - RATES.maintenanceRateLimitWindowMs);
  const rlKind = cur.rl.kind ?? s.rl.kind;
  s.rl = {
    streak: Math.max(cur.rl.streak, s.rl.streak),
    afterCooldown: cur.rl.afterCooldown || s.rl.afterCooldown,
    firstAfter: Math.max(cur.rl.firstAfter, s.rl.firstAfter),
    ...(rlKind ? { kind: rlKind } : {}),
  };
  const lm = Math.max(cur.lastMutationAt ?? 0, s.lastMutationAt ?? 0);
  if (lm) s.lastMutationAt = lm;
  if (cur.stop && !s.stop) s.stop = cur.stop;
  return s;
}

/** Build the state that replaces `current` after an import. */
export function applyImport(
  current: OwnerData | null,
  f: Omit<ExportFile, 'format' | 'version'>,
  now: number,
): OwnerData {
  if (current?.intent) throw new Error('A request is still unresolved; import again once it is reconciled.');
  const meta: Meta = structuredClone(f.meta);
  meta.provenance = 'imported';
  meta.settings.enabled = false;
  const feed: FeedState = structuredClone(f.feed);
  feed.nextAt = now;
  const sched = keepStricterRates(f.sched, current?.sched, now);
  adoptSpacingDefault(sched);
  // The imported job keeps its own spacing; never lower the live one mid-job.
  if (current && sched.phase === 'catchup') sched.spacingMs = Math.max(sched.spacingMs, current.sched.spacingMs);
  const d = new OwnerData(f.owner, meta, feed, sched);
  d.job = f.job ? structuredClone(f.job) : null;
  d.log = structuredClone(f.log);
  for (const [id, rec] of Object.entries(f.targets)) {
    const target = structuredClone(rec);
    if ('fw' in target) delete target.fw;
    d.put(id, target);
  }
  return d;
}

/** Fresh state for `owner` that keeps the current rate accounting (local reset). */
export function freshState(owner: string, current: OwnerData | null, now: number): OwnerData {
  if (current?.intent) throw new Error('A request is still unresolved; reset once it is reconciled.');
  const base = newSched();
  const sched = keepStricterRates(base, current?.sched, now);
  return new OwnerData(owner, newMeta(owner, now), newFeed(), sched);
}
