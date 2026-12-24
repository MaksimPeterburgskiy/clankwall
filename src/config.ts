/**
 * Central defaults. Every number here is a local engineering choice, not a
 * documented or verified X limit. Nothing in this file guarantees that X will
 * not rate-limit, challenge or restrict an account.
 */

export const SEC = 1_000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** Storage key namespace (bumped when the layout changes incompatibly). */
export const SCRIPT_NS = 'cwb2';

export const FEED = {
  origin: 'https://clankwall.vogel.dev',
  levelsUrl: 'https://blockedforaireply.com/api/accounts.json',
  /** Primary: one-request NDJSON export (flag requested explicitly). */
  exportPath: '/api/accounts.ndjson',
  /** Fallback only: snapshot-pinned paged JSON API. */
  pagedPath: '/api/accounts',
  flag: 'all',
  pageLimit: 500,
  maxPages: 60,
  maxPagedRestarts: 3,
  maxAccounts: 50_000,
  maxBodyChars: 16_000_000,
  requestTimeoutMs: 60 * SEC,
  totalTimeoutMs: 5 * MIN,
  refreshIntervalMs: 6 * HOUR,
  /** Retry schedule after failed refreshes (last value repeats). */
  retryBackoffMs: [15 * MIN, 1 * HOUR, 3 * HOUR, 6 * HOUR],
  /** Minimum gap between user-triggered refreshes. */
  manualRefreshMinGapMs: 2 * MIN,
  /** Mutations pause when the last successful refresh is older than this. */
  staleAfterMs: 24 * HOUR,
} as const;

export const RATES = {
  /**
   * Catch-up: one mutation at a time, starting this far apart. A rate limit
   * widens it and nothing shortens it again by itself. Changing this default
   * reaches a stored job only while that job is still at its old default.
   */
  catchupSpacingMs: 5 * SEC,
  /** The default before stored schedulers recorded which default they started from. */
  legacyCatchupSpacingMs: 30 * SEC,
  /** Each catch-up write rate limit widens the spacing by this factor... */
  spacingGrowth: 1.5,
  /** ...up to this cap. */
  spacingMaxMs: 5 * MIN,
  /** Maintenance (changes only). */
  maintenanceSpacingMs: 15 * MIN,
  maintenancePerDay: 25,
  /** friendships/lookup batch size, and how long a batch classification stays valid. */
  lookupBatchMax: 100,
  batchMaxAgeMs: 60 * MIN,
  /** Gap between batched relationship reads in every phase (not a budget, just no burst). */
  readGapMs: 5 * SEC,
  /** 429 / code 88 handling. */
  rateLimitPadMs: 2 * MIN,
  rateLimitFallbackMs: 15 * MIN,
  rateLimitFallbackMaxMs: 24 * HOUR,
  /** A reset further away than this is implausible and treated as missing. */
  rateLimitResetMaxAheadMs: 24 * HOUR,
  /** Stop when this many rate limits in a row hit the first request after a cooldown. */
  firstAfterCooldownStop: 3,
  /** Maintenance: a second rate limit inside this window stops automation. */
  maintenanceRateLimitWindowMs: 7 * DAY,
  /** Network / 5xx backoff ladder (last value repeats). */
  backoffMs: [1 * MIN, 5 * MIN, 30 * MIN],
  /** Failed unblock attempts before requiring a manual retry. */
  maxTargetFailures: 3,
  requestTimeoutMs: 20 * SEC,
  maxResponseChars: 2_000_000,
} as const;

export const REMOVAL = {
  /** Continuous absence from every successful refresh. */
  graceMs: 72 * HOUR,
  /** The unblock runs only this soon after a successful refresh that still shows absence. */
  freshRefreshMs: 30 * MIN,
} as const;

export const MAINTENANCE = {
  /** Offer "Process as catch-up job" when the pending backlog exceeds this. */
  catchupOfferBacklog: 50,
} as const;

export const STORAGE = {
  targetsPerChunk: 250,
  logKeep: 80,
} as const;

export const COORD = {
  leaderLock: `${SCRIPT_NS}-leader`,
  /** Leader heartbeat in storage: detects a second leader in a context that does not share locks. */
  heartbeatMs: 30 * SEC,
  heartbeatStaleMs: 3 * MIN,
} as const;

export const ENGINE = {
  /** Upper bound on one idle sleep, so state changes are noticed. */
  maxSleepMs: 60 * SEC,
  minSleepMs: 1 * SEC,
} as const;
