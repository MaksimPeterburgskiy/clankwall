import { MAINTENANCE } from '../config.ts';
import type { Role } from '../coord/leader.ts';
import { handle } from '../engine/decide.ts';
import { ctxOf, isStale, jobRemaining, queuedBlocks, removalCandidate, retryable } from '../engine/reconcile.ts';
import type { OwnerData } from '../storage/store.ts';

export type HaltCode = 'owner_changed' | 'storage' | 'internal';
type BlockedCode = 'route' | 'no_owner';

interface ViewInput {
  now: number;
  role: Role;
  roleMessage: string;
  owner: string | null;
  halted: { code: HaltCode; message: string } | null;
  blocked: { code: BlockedCode; message: string } | null;
  problems: string[];
  data: OwnerData | null;
  manualRefresh: boolean;
}

function overview(d: OwnerData, now: number) {
  const {
    sched,
    feed,
    meta: { settings },
  } = d;
  const ctx = ctxOf(d);
  const queued = queuedBlocks(d, ctx, false).length;
  let blocked = 0;
  let removals = 0;
  const uncertain: string[] = [];
  for (const [id, r] of d.targets) {
    if (r.s === 'blocked') blocked++;
    if (removalCandidate(d, id, r, ctx)) removals++;
    if (r.s === 'uncertain') uncertain.push(handle(d, id));
  }
  const total = sched.phase === 'catchup' ? sched.job?.total : undefined;
  const stale = !feed.accepted?.levels || isStale(d, now);
  const until = Math.max(sched.cooldown?.until ?? 0, sched.backoff?.until ?? 0);
  return {
    blocked,
    queued,
    removals,
    uncertain,
    stale,
    failed: retryable(d, ctx).map((id) => ({ label: handle(d, id), block: d.targets.get(id)?.s === 'pending' })),
    job: total ? { total, done: total - jobRemaining(d, ctx) } : null,
    setup: sched.phase === 'setup',
    stop: sched.stop,
    wait: until > now ? until - now : 0,
    offerCatchup:
      sched.phase === 'maintenance' &&
      settings.enabled &&
      !stale &&
      !sched.stop &&
      !d.intent &&
      until <= now &&
      queued > MAINTENANCE.catchupOfferBacklog,
    settings: { ...settings },
    accounts: feed.accepted?.total,
    updated: feed.lastSuccessAt,
    error: feed.lastError,
    log: d.log.slice().reverse(),
  };
}

export function buildView({ data, ...input }: ViewInput) {
  return { ...input, summary: data && overview(data, input.now) };
}

export type View = ReturnType<typeof buildView>;
