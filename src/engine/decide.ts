import { RATES, REMOVAL } from '../config.ts';
import type { OwnerData } from '../storage/store.ts';
import type { Intent } from '../types.ts';
import {
  ctxOf,
  freshlyClassified,
  isStale,
  queuedBlocks,
  removalCandidate,
  removalDue,
  removalMatured,
  type Ctx,
} from './reconcile.ts';
import { nextMutationAt } from './rates.ts';

type Action =
  | { kind: 'refresh'; why: 'scheduled' | 'manual' | 'removal' }
  | { kind: 'reconcile'; intent: Intent }
  | { kind: 'lookup'; ids: string[] }
  /** `ids` are the due removals read together (up to one batch); `id` is the one unblocked now. */
  | { kind: 'unblock'; id: string; ids: string[] }
  | { kind: 'block'; id: string }
  | { kind: 'completeJob' }
  | { kind: 'wait'; until: number }
  | { kind: 'idle' };

interface DecideInput {
  now: number;
  manualRefresh: boolean;
}

/** Blocked targets whose grace period has passed, oldest first. */
function maturedRemovals(d: OwnerData, ctx: Ctx, now: number): string[] {
  const out: [string, number][] = [];
  for (const [id, r] of d.targets) if (removalCandidate(d, id, r, ctx) && removalMatured(r, now)) out.push([id, r.ms!]);
  return out.sort((a, b) => a[1] - b[1]).map((x) => x[0]);
}

export function decide(d: OwnerData, input: DecideInput): Action {
  const { now } = input;
  const s = d.sched;
  const set = d.meta.settings;
  if (input.manualRefresh) return { kind: 'refresh', why: 'manual' };
  if (now >= d.feed.nextAt) return { kind: 'refresh', why: 'scheduled' };
  if (s.stop || !set.enabled || s.phase === 'setup') return { kind: 'idle' };
  const gate = Math.max(s.cooldown?.until ?? 0, s.backoff?.until ?? 0);
  if (now < gate) return { kind: 'wait', until: gate };
  if (d.intent && !d.intent.outcome) return { kind: 'reconcile', intent: d.intent };
  if (!d.feed.accepted?.levels || isStale(d, now)) return { kind: 'idle' };
  const ctx = ctxOf(d);
  const slot = nextMutationAt(s, now);
  const removals = maturedRemovals(d, ctx, now);
  const dueIds = removals.filter((id) => removalDue(d, d.targets.get(id)!, now)).slice(0, RATES.lookupBatchMax);
  const due = dueIds[0];
  // Reads that close records use no mutation slot, so they are paced on their own.
  const readAt = (s.lastReadAt ?? 0) + RATES.readGapMs;
  const queue = queuedBlocks(d, ctx, s.phase === 'catchup');
  const nextBlock = queue[0];

  if (now < slot && (due || nextBlock)) return { kind: 'wait', until: slot };
  if (now >= slot) {
    // Removals first.
    if (due) {
      if (now < readAt) return { kind: 'wait', until: readAt };
      return { kind: 'unblock', id: due, ids: dueIds };
    }
    if (removals.length) {
      const lastTry = d.feed.lastAttemptAt ?? 0;
      if (now - lastTry >= REMOVAL.freshRefreshMs && (d.feed.failures === 0 || now >= d.feed.nextAt)) {
        return { kind: 'refresh', why: 'removal' };
      }
    }
    if (nextBlock) {
      const first = d.targets.get(nextBlock)!;
      if (!freshlyClassified(first, now)) {
        if (now < readAt) return { kind: 'wait', until: readAt };
        const ids = queue.slice(0, RATES.lookupBatchMax).filter((id) => !freshlyClassified(d.targets.get(id)!, now));
        return { kind: 'lookup', ids };
      }
      return { kind: 'block', id: nextBlock };
    }
  }
  if (s.phase === 'catchup' && !nextBlock) return { kind: 'completeJob' };
  if (removals.length) {
    return {
      kind: 'wait',
      until: Math.max(slot, (d.feed.lastAttemptAt ?? 0) + REMOVAL.freshRefreshMs, d.feed.failures ? d.feed.nextAt : 0),
    };
  }
  return { kind: 'idle' };
}

export function handle(d: OwnerData, id: string): string {
  const h = d.targets.get(id)?.h;
  return h ? `@${h}` : id;
}
