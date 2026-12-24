/**
 * Persisted data model (per X account = "owner"). Every key is small and
 * written on its own; see storage/store.ts for the key layout.
 */

export type Phase = 'setup' | 'catchup' | 'maintenance';

/**
 * Per-target status.
 *  pending      in the list, not yet blocked by this script (queued while listed)
 *  blocked      blocked by this script, confirmed from X's response (script-owned)
 *  preexisting  already blocked when first looked up: never auto-unblocked
 *  following    legacy (earlier versions skipped followed accounts); converted to pending on load
 *  gone         deleted/suspended/not returned by X (re-queued if it re-enters the list)
 *  uncertain    a block appeared after an unconfirmed request: never auto-unblocked
 *  unblocked    a script-owned block that was undone (closed)
 */
export type Status = 'pending' | 'blocked' | 'preexisting' | 'following' | 'gone' | 'uncertain' | 'unblocked';

export const STATUSES: readonly Status[] = ['pending', 'blocked', 'preexisting', 'following', 'gone', 'uncertain', 'unblocked'];

export interface TargetRec {
  s: Status;
  /** In the latest accepted list. */
  in: boolean;
  /** Time of the status change. */
  at: number;
  /** Last-known handle (display only). */
  h?: string;
  /** Missing since: first successful refresh that no longer listed it. */
  ms?: number;
  /** Pending: time of the batch lookup that found it blockable. Blocked: time of the pre-unblock read. */
  c?: number;
  /** Failed attempts on the current operation (network/5xx/crash). */
  f?: number;
  /** Held for review: automation skips it until the user retries. */
  hold?: boolean;
  /** Short diagnostic note. */
  n?: string;
}

export interface Settings {
  /** false = paused: no requests to X. */
  enabled: boolean;
  /** Last time the user enabled; a pause signal newer than this pauses. */
  enabledAt: number;
  /** Automatic unblocking of script-owned blocks after removal from the list. */
  autoRemoval: boolean;
  /** "Always allow": never block. Also receives "do not reblock" overrides. */
  allow: string[];
  /** "Keep blocked": never auto-unblock. */
  keep: string[];
}

type Provenance = 'fresh' | 'imported';

export interface Meta {
  v: 2;
  owner: string;
  createdAt: number;
  provenance: Provenance;
  settings: Settings;
}

export type FeedSource = 'export' | 'paged';

export interface LevelsInfo {
  confirmed: number;
  /** Confirmed IDs absent from Clankwall. */
  extra: number;
  etag?: string;
}

export interface FeedSnapshotInfo {
  /** Absent on Clankwall-only snapshots saved before 0.2.0. */
  levels?: LevelsInfo;
  snapshot: string;
  etag?: string;
  total: number;
  fetchedAt: number;
  source: FeedSource;
  added: number;
  removed: number;
}

export interface FeedState {
  accepted?: FeedSnapshotInfo;
  /** Last successful refresh (accepted 200 or 304). Freshness and removal evidence use this. */
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  failures: number;
  /** Next scheduled refresh. */
  nextAt: number;
  lastError?: string;

}

export type StopCode =
  | 'auth' // 401 / 32 / 353 / missing CSRF cookie
  | 'account' // 326 / 64 / 226: locked, suspended, flagged for automation
  | 'unknown' // other 403, 404 without 50/17, unexpected 200 body, redirect, other status
  | 'rate_limit_repeated' // three rate limits in a row on the first request after a cooldown
  | 'maintenance_rate_limit' // second rate limit within seven days in maintenance
  | 'owner_changed' // signed-in account changed while a request was in flight
  | 'storage'; // a storage write failed

export interface StopInfo {
  code: StopCode;
  message: string;
  at: number;
}

interface JobInfo {
  id: string;
  kind: 'initial' | 'backlog';
  startedAt: number;
  total: number;
  completedAt?: number;
}

export interface Sched {
  phase: Phase;
  job?: JobInfo;
  /** Current catch-up spacing; widened on rate limits and kept for the rest of the job. */
  spacingMs: number;
  /** The default `spacingMs` started from (absent in state written before the default changed). */
  spacingBase?: number;
  lastMutationAt?: number;
  /** Maintenance attempt times, rolling 24 h (never reset by phase change or import). */
  maint: number[];
  /** Maintenance rate-limit times, rolling 7 days. */
  maintRateLimits: number[];
  cooldown?: { until: number; reason: string };
  rl: {
    /** Consecutive rate limits without a successful request in between. */
    streak: number;
    /** The next request is the first after a rate-limit cooldown. */
    afterCooldown: boolean;
    /** Consecutive rate limits that hit the first request after a cooldown. */
    firstAfter: number;
    /**
     * Class of the request that was last rate-limited. X limits reads and
     * writes separately, so only an answer of the same class ends the streak
     * (a successful read between rate-limited blocks does not).
     */
    kind?: 'read' | 'write';
  };
  /** Network / 5xx backoff. */
  backoff?: { until: number; count: number };
  stop?: StopInfo;
  /** Last batched relationship read (pre-block and pre-unblock reads). */
  lastReadAt?: number;
}

export interface Intent {
  id: string;
  target: string;
  op: 'block' | 'unblock';
  /** Relationship seen before sending. */
  before: 'not_blocking' | 'blocking';
  at: number;
  phase: Phase;
  /** Set once X answered; recovery applies it instead of reconciling. */
  outcome?: Outcome;
}

export type Outcome =
  | { kind: 'confirmed'; at: number }
  | { kind: 'gone'; at: number; code?: number }
  | { kind: 'not_applied'; at: number; reason: string };

export interface JobIds {
  id: string;
  ids: string[];
}

export interface LogEntry {
  at: number;
  text: string;
}
