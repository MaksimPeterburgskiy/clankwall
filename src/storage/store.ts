/**
 * Durable, script-private state per X account, split into small keys so one
 * action rewrites only what it touched:
 *
 *   cwb2:o:<owner>:meta     settings, provenance
 *   cwb2:o:<owner>:feed     accepted snapshot info, refresh schedule
 *   cwb2:o:<owner>:sched    phase, job, spacing, cooldown, attempt history, stop
 *   cwb2:o:<owner>:intent   the one mutation in flight (written before sending)
 *   cwb2:o:<owner>:job      catch-up job target IDs (written once per job)
 *   cwb2:o:<owner>:log      short rolling diagnostics log
 *   cwb2:o:<owner>:t:<n>    per-target records, ~250 per chunk
 *   cwb2:o:<owner>:pause    pause signal (any tab may write it)
 *   cwb2:hb                 leader heartbeat
 *
 * Only the leader tab writes owner state (see coord/leader.ts). No cookies or
 * tokens are ever stored.
 */
import { SCRIPT_NS, STORAGE } from '../config.ts';
import type { FeedState, Intent, JobIds, LogEntry, Meta, Sched, TargetRec } from '../types.ts';
import type { KV } from './kv.ts';
import {
  assertChunk,
  assertFeed,
  assertIntent,
  assertJob,
  assertLog,
  assertMeta,
  assertSched,
  check,
  newFeed,
  newMeta,
  newSched,
} from './schema.ts';

export const KEYS = {
  prefix: (owner: string) => `${SCRIPT_NS}:o:${owner}:`,
  meta: (o: string) => `${SCRIPT_NS}:o:${o}:meta`,
  feed: (o: string) => `${SCRIPT_NS}:o:${o}:feed`,
  staged: (o: string) => `${SCRIPT_NS}:o:${o}:staged`,
  sched: (o: string) => `${SCRIPT_NS}:o:${o}:sched`,
  intent: (o: string) => `${SCRIPT_NS}:o:${o}:intent`,
  job: (o: string) => `${SCRIPT_NS}:o:${o}:job`,
  log: (o: string) => `${SCRIPT_NS}:o:${o}:log`,
  chunk: (o: string, n: number) => `${SCRIPT_NS}:o:${o}:t:${n}`,
  pause: (o: string) => `${SCRIPT_NS}:o:${o}:pause`,
  ack: (o: string) => `${SCRIPT_NS}:o:${o}:ack`,
  heartbeat: `${SCRIPT_NS}:hb`,
};

const CHUNK_RE = /:t:(\d{1,6})$/;

/** In-memory copy of one owner's state (the leader's working set; followers' read-only view). */
export class OwnerData {
  readonly targets = new Map<string, TargetRec>();
  readonly chunkOf = new Map<string, number>();
  readonly chunks = new Map<number, string[]>();
  private dirty = new Set<number>();
  intent: Intent | null = null;
  job: JobIds | null = null;
  log: LogEntry[] = [];

  constructor(
    readonly owner: string,
    public meta: Meta,
    public feed: FeedState,
    public sched: Sched,
  ) {
    // A pre-0.3 account check could be enabled while writes were disabled.
    const settings = meta.settings;
    if (sched.phase === 'setup' || ('dryRun' in settings && settings.dryRun)) settings.enabled = false;
    if ('dryRun' in settings) delete settings.dryRun;
    if ('quarantine' in feed) {
      // Never use a previously staged list as evidence for an unblock.
      delete feed.quarantine;
      if (feed.accepted) delete feed.accepted.etag;
      delete feed.lastSuccessAt;
      feed.nextAt = 0;
    }
    if ('history' in feed) delete feed.history;
    for (const key of ['recent', 'lastAction', 'lastActionAt', 'offerCatchup'] as const) {
      Reflect.deleteProperty(sched, key);
    }
  }

  /** Insert or replace a record and mark its chunk for writing. */
  put(id: string, rec: TargetRec): void {
    let n = this.chunkOf.get(id);
    if (n === undefined) {
      const last = this.chunks.size ? Math.max(...this.chunks.keys()) : -1;
      const lastIds = last >= 0 ? this.chunks.get(last)! : null;
      n = lastIds && lastIds.length < STORAGE.targetsPerChunk ? last : last + 1;
      if (!this.chunks.has(n)) this.chunks.set(n, []);
      this.chunks.get(n)!.push(id);
      this.chunkOf.set(id, n);
    }
    this.targets.set(id, rec);
    this.dirty.add(n);
  }

  /** Change fields of an existing record. */
  update(id: string, patch: Partial<TargetRec>, remove: (keyof TargetRec)[] = []): TargetRec {
    const cur = this.targets.get(id);
    if (!cur) throw new Error(`no record for ${id}`);
    const next: TargetRec = { ...cur, ...patch };
    for (const k of remove) delete next[k];
    this.put(id, next);
    return next;
  }

  takeDirty(): number[] {
    const out = [...this.dirty];
    this.dirty.clear();
    return out;
  }

  chunkValue(n: number): string {
    const t: Record<string, TargetRec> = {};
    for (const id of this.chunks.get(n) ?? []) t[id] = this.targets.get(id)!;
    return JSON.stringify({ v: 2, t });
  }
}

type LoadResult = { ok: true; data: OwnerData; fresh: boolean; migrated: boolean } | { ok: false; problems: string[] };

function parse(raw: string | undefined): unknown {
  return raw === undefined ? undefined : JSON.parse(raw);
}

export class Store {
  constructor(readonly kv: KV) {}

  async load(owner: string, now: number): Promise<LoadResult> {
    const problems: string[] = [];
    const read = async <T>(key: string, assert: (v: unknown) => void, fallback: () => T): Promise<T> => {
      let raw: string | undefined;
      try {
        raw = await this.kv.get(key);
      } catch (e) {
        problems.push(`${key}: unreadable (${e instanceof Error ? e.message : String(e)})`);
        return fallback();
      }
      if (raw === undefined) return fallback();
      try {
        const v = parse(raw);
        const err = check(() => assert(v));
        if (err) {
          problems.push(`${key}: ${err}`);
          return fallback();
        }
        return v as T;
      } catch {
        problems.push(`${key}: not valid JSON`);
        return fallback();
      }
    };

    const keys = (await this.kv.list()).filter((k) => k.startsWith(KEYS.prefix(owner)));
    const fresh = !keys.some((k) => k === KEYS.meta(owner));
    const meta = await read<Meta>(
      KEYS.meta(owner),
      (v) => assertMeta(v, owner),
      () => newMeta(owner, now),
    );
    const feed = await read<FeedState>(KEYS.feed(owner), assertFeed, newFeed);
    const sched = await read<Sched>(KEYS.sched(owner), assertSched, newSched);
    let migrated =
      'dryRun' in meta.settings ||
      'history' in feed ||
      'quarantine' in feed ||
      'recent' in sched ||
      keys.includes(KEYS.staged(owner)) ||
      keys.includes(KEYS.ack(owner));
    const data = new OwnerData(owner, meta, feed, sched);
    data.intent = await read<Intent | null>(KEYS.intent(owner), assertIntent, () => null);
    data.job = await read<JobIds | null>(KEYS.job(owner), assertJob, () => null);
    data.log = await read<LogEntry[]>(KEYS.log(owner), assertLog, () => []);

    const chunkKeys = keys
      .map((k) => ({ k, m: CHUNK_RE.exec(k) }))
      .filter((x): x is { k: string; m: RegExpExecArray } => x.m !== null && x.k === KEYS.chunk(owner, Number(x.m[1])))
      .map((x) => ({ k: x.k, n: Number(x.m[1]) }))
      .sort((a, b) => a.n - b.n);
    for (const { k, n } of chunkKeys) {
      const chunk = await read<{ v: 2; t: Record<string, TargetRec> } | null>(k, assertChunk, () => null);
      if (!chunk) continue;
      const ids: string[] = [];
      for (const [id, rec] of Object.entries(chunk.t)) {
        if (data.chunkOf.has(id)) {
          problems.push(`${k}: account ${id} appears in two chunks`);
          continue;
        }
        data.targets.set(id, rec);
        data.chunkOf.set(id, n);
        if ('fw' in rec) {
          delete rec.fw;
          data.put(id, rec);
          migrated = true;
        }
        ids.push(id);
      }
      data.chunks.set(n, ids);
    }
    if (data.job && sched.job && data.job.id !== sched.job.id)
      problems.push('job IDs belong to a different job than the scheduler');
    if (sched.job && !data.job && sched.job.completedAt === undefined)
      problems.push('the running job has no target list');
    // The pause and acknowledgement keys may be written by any tab before the leader saved anything.
    const stateKeys = keys.filter((k) => k !== KEYS.pause(owner) && k !== KEYS.ack(owner));
    if (fresh && stateKeys.length > 0) problems.push('state exists without its meta record');
    if (problems.length) return { ok: false, problems };
    return { ok: true, data, fresh, migrated };
  }

  async saveMigration(d: OwnerData): Promise<void> {
    await this.saveMeta(d);
    await this.saveFeed(d);
    await this.saveSched(d);
    await this.saveTargets(d);
    await this.kv.delete(KEYS.staged(d.owner));
    await this.kv.delete(KEYS.ack(d.owner));
  }

  private async put(key: string, value: unknown): Promise<void> {
    await this.kv.set(key, JSON.stringify(value));
  }

  saveMeta = (d: OwnerData) => this.put(KEYS.meta(d.owner), d.meta);
  saveFeed = (d: OwnerData) => this.put(KEYS.feed(d.owner), d.feed);
  saveSched = (d: OwnerData) => this.put(KEYS.sched(d.owner), d.sched);
  saveLog = (d: OwnerData) => this.put(KEYS.log(d.owner), d.log);

  async saveIntent(d: OwnerData): Promise<void> {
    if (d.intent) await this.put(KEYS.intent(d.owner), d.intent);
    else await this.kv.delete(KEYS.intent(d.owner));
  }

  async saveJob(d: OwnerData): Promise<void> {
    if (d.job) await this.put(KEYS.job(d.owner), d.job);
    else await this.kv.delete(KEYS.job(d.owner));
  }

  /** Write every chunk touched since the last call. */
  async saveTargets(d: OwnerData): Promise<number> {
    const dirty = d.takeDirty();
    for (const n of dirty) await this.kv.set(KEYS.chunk(d.owner, n), d.chunkValue(n));
    return dirty.length;
  }

  /** Write a complete state (fresh start, import). */
  async saveAll(d: OwnerData): Promise<void> {
    await this.saveMeta(d);
    await this.saveFeed(d);
    await this.saveSched(d);
    await this.saveJob(d);
    await this.saveIntent(d);
    await this.saveLog(d);
    for (const n of d.chunks.keys()) await this.kv.set(KEYS.chunk(d.owner, n), d.chunkValue(n));
    d.takeDirty();
  }

  /**
   * Replace one owner's whole state (import, reset). Chunks that the new
   * state does not use are deleted afterwards, so an interruption leaves
   * duplicate IDs (detected on load) rather than silently missing records.
   */
  async replace(d: OwnerData): Promise<void> {
    const old = (await this.kv.list()).filter((k) => k.startsWith(`${KEYS.prefix(d.owner)}t:`));
    await this.saveAll(d);
    const keep = new Set([...d.chunks.keys()].map((n) => KEYS.chunk(d.owner, n)));
    for (const k of old) if (!keep.has(k)) await this.kv.delete(k);
  }

  /** The scheduler record alone, if readable (rate accounting survives damaged state). */
  async readSched(owner: string): Promise<Sched | null> {
    try {
      const v = parse(await this.kv.get(KEYS.sched(owner)));
      return v !== undefined && check(() => assertSched(v)) === null ? (v as Sched) : null;
    } catch {
      return null;
    }
  }

  /** Raw stored strings of one owner (diagnostics / export of damaged state). */
  async raw(owner: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const k of (await this.kv.list()).sort()) {
      if (!k.startsWith(KEYS.prefix(owner))) continue;
      const v = await this.kv.get(k);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  async readPause(owner: string): Promise<number> {
    const v = Number(await this.kv.get(KEYS.pause(owner)).catch(() => undefined));
    return Number.isFinite(v) ? v : 0;
  }

  writePause = (owner: string, at: number) => this.kv.set(KEYS.pause(owner), String(at));
}
