/**
 * Pacing and rate-limit bookkeeping. Pure functions over
 * the persisted scheduler record; the worker saves the record afterwards.
 */
import { DAY, RATES } from '../config.ts';
import type { Phase, Sched, StopInfo } from '../types.ts';
import { fmtDuration } from '../util/time.ts';
import type { XRateInfo } from '../x/client.ts';

/** When the cooldown after a rate limit ends, and why. */
function cooldownEnd(rate: XRateInfo, streakBefore: number, now: number): { until: number; why: string } {
  const max = RATES.rateLimitResetMaxAheadMs;
  if (rate.resetAt !== undefined && rate.resetAt > now && rate.resetAt - now <= max) {
    return { until: rate.resetAt + RATES.rateLimitPadMs, why: 'x-rate-limit-reset + 2 min' };
  }
  if (rate.retryAfterMs !== undefined && rate.retryAfterMs > 0 && rate.retryAfterMs <= max) {
    return { until: now + rate.retryAfterMs + RATES.rateLimitPadMs, why: 'Retry-After + 2 min' };
  }
  const wait = Math.min(RATES.rateLimitFallbackMs * 2 ** Math.min(streakBefore, 20), RATES.rateLimitFallbackMaxMs);
  return { until: now + wait, why: 'no usable reset time' };
}

interface RateLimitEffect {
  stop?: StopInfo;
  widened: boolean;
}

/**
 * Record a rate limit (HTTP 429 or code 88).
 *  - cooldown until reset/Retry-After + 2 min, else 15 min doubling to 24 h;
 *  - a write rate limit during catch-up widens the spacing ×1.5 (max 5 min)
 *    for the rest of the job;
 *  - three rate limits in a row on the first request after a cooldown stop;
 *  - in maintenance a second rate limit within seven days stops.
 */
export function onRateLimited(s: Sched, rate: XRateInfo, now: number, opts: { phase: Phase; isWrite: boolean; what: string }): RateLimitEffect {
  const end = cooldownEnd(rate, s.rl.streak, now);
  s.cooldown = { until: end.until, reason: `X rate limit on ${opts.what} (${end.why}); resumes automatically in ${fmtDuration(end.until - now)}` };
  s.rl.firstAfter = s.rl.afterCooldown ? s.rl.firstAfter + 1 : 0;
  s.rl.streak += 1;
  s.rl.afterCooldown = true;
  s.rl.kind = opts.isWrite ? 'write' : 'read';
  let widened = false;
  if (opts.phase === 'catchup' && opts.isWrite) {
    const next = Math.min(Math.round(s.spacingMs * RATES.spacingGrowth), RATES.spacingMaxMs);
    widened = next > s.spacingMs;
    s.spacingMs = Math.max(s.spacingMs, next);
  }
  const effect: RateLimitEffect = { widened };
  if (s.rl.firstAfter >= RATES.firstAfterCooldownStop) {
    effect.stop = {
      code: 'rate_limit_repeated',
      message: `X rate-limited the first request after a cooldown ${s.rl.firstAfter} times in a row. Stopped for review.`,
      at: now,
    };
  }
  if (opts.phase === 'maintenance') {
    s.maintRateLimits = [...s.maintRateLimits.filter((t) => now - t < RATES.maintenanceRateLimitWindowMs), now];
    if (s.maintRateLimits.length >= 2) {
      effect.stop = {
        code: 'maintenance_rate_limit',
        message: 'A second X rate limit within seven days during maintenance. At 25 actions a day this should not happen, so automation stopped for review.',
        at: now,
      };
    }
  }
  return effect;
}

/**
 * Any request X answered normally (including "not found"). Ends the network
 * backoff, and the rate-limit streak if it belongs to the same request class.
 */
export function onAnswered(s: Sched, isWrite: boolean): void {
  delete s.backoff;
  if (s.rl.kind && s.rl.kind !== (isWrite ? 'write' : 'read')) return;
  s.rl = { streak: 0, afterCooldown: false, firstAfter: 0 };
}

/** Network error, timeout or 5xx: back off 1, 5, then 30 minutes. */
export function onTransient(s: Sched, now: number): number {
  const count = (s.backoff?.count ?? 0) + 1;
  const wait = RATES.backoffMs[Math.min(count, RATES.backoffMs.length) - 1]!;
  s.backoff = { until: now + wait, count };
  return wait;
}

export function pruneMaint(s: Sched, now: number): void {
  s.maint = s.maint.filter((t) => now - t < DAY);
  s.maintRateLimits = s.maintRateLimits.filter((t) => now - t < RATES.maintenanceRateLimitWindowMs);
}

/**
 * Bring a stored scheduler in line with the current catch-up default.
 * A job still at the default it started from takes the new default; a job
 * that rate limits have widened keeps its spacing (or the new default, if
 * that is larger). Returns what happened so the caller can log and save.
 */
export function adoptSpacingDefault(s: Sched): { from: number; to: number } | null {
  const base = s.spacingBase ?? RATES.legacyCatchupSpacingMs;
  const now = RATES.catchupSpacingMs;
  if (s.spacingBase === now) return null;
  const from = s.spacingMs;
  s.spacingMs = from === base ? now : Math.max(from, now);
  s.spacingBase = now;
  return { from, to: s.spacingMs };
}

/** Earliest time the next block/unblock may be sent in this phase. */
export function nextMutationAt(s: Sched, now: number): number {
  const last = s.lastMutationAt ?? 0;
  if (s.phase === 'maintenance') {
    const recent = s.maint.filter((t) => now - t < DAY).sort((a, b) => a - b);
    let t = Math.max(last + RATES.maintenanceSpacingMs, (recent[recent.length - 1] ?? 0) + RATES.maintenanceSpacingMs);
    if (recent.length >= RATES.maintenancePerDay) t = Math.max(t, recent[recent.length - RATES.maintenancePerDay]! + DAY);
    return t;
  }
  return last + s.spacingMs;
}
