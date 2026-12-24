/**
 * Clankwall list download. A refresh yields either one complete, validated
 * snapshot, an "unchanged" answer (304 to If-None-Match), or an error.
 * Partial or failed downloads never become a list.
 *
 * Primary:  GET /api/accounts.ndjson?flag=all   (one request, ETag/304)
 * Fallback (export unavailable only): paged /api/accounts?flag=all, pinned
 *   to the first page's snapshot, restarted on HTTP 409 snapshot_changed.
 */
import { FEED } from '../config.ts';
import { compareIds, HANDLE_RE, isNumericId } from '../util/ids.ts';
import type { Clock } from '../util/time.ts';
import type { FeedSnapshotInfo, FeedSource, LevelsInfo } from '../types.ts';

export interface HttpRequest {
  url: string;
  timeoutMs: number;
  headers?: Record<string, string>;
}

export interface HttpResponse {
  status: number;
  /** Final URL after redirects, if the transport reports it. */
  finalUrl?: string;
  /** Lower-case header names. */
  headers: Record<string, string>;
  text: string;
}

/** Credential-less GET. Must settle within `timeoutMs`. */
export type HttpGet = (req: HttpRequest) => Promise<HttpResponse>;

interface FeedAccount {
  id: string;
  username?: string;
}

export interface FeedList {
  levels?: LevelsInfo;
  snapshot: string;
  etag?: string;
  total: number;
  accounts: FeedAccount[];
  fetchedAt: number;
  source: FeedSource;
}

type FeedErrorKind = 'network' | 'http' | 'schema' | 'inconsistent' | 'limits';

interface FeedError {
  kind: FeedErrorKind;
  message: string;
}

type FeedResult =
  | { ok: true; kind: 'list'; feed: FeedList }
  | { ok: true; kind: 'unchanged'; fetchedAt: number; etag?: string }
  | { ok: false; error: FeedError };

const SNAPSHOT_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ETAG_RE = /^(W\/)?"[\x21\x23-\x7e]{1,200}"$/;

export function exportUrl(): string {
  return `${FEED.origin}${FEED.exportPath}?flag=${FEED.flag}`;
}

export function firstPageUrl(): string {
  return `${FEED.origin}${FEED.pagedPath}?flag=${FEED.flag}&limit=${FEED.pageLimit}`;
}

const fail = (kind: FeedErrorKind, message: string): { ok: false; error: FeedError } => ({ ok: false, error: { kind, message } });

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function redirected(requested: string, finalUrl: string | undefined): string | null {
  if (!finalUrl) return null;
  try {
    const a = new URL(requested);
    const b = new URL(finalUrl);
    if (a.origin !== b.origin || a.pathname !== b.pathname) return `request was redirected to ${b.origin}${b.pathname}`;
    return null;
  } catch {
    return 'unparseable final URL';
  }
}

function account(a: unknown, where: string): FeedAccount | string {
  if (!isObj(a)) return `${where} is not an object`;
  if (!isNumericId(a.id)) return `${where} has a non-string or malformed id`;
  if (a.username !== undefined && a.username !== null && typeof a.username !== 'string') return `${where} has a malformed username`;
  const username = typeof a.username === 'string' && HANDLE_RE.test(a.username) ? a.username : undefined;
  return username ? { id: a.id, username } : { id: a.id };
}

/** Validate an NDJSON export body against its announced total. */
export function parseExport(text: string, totalHeader: string | undefined): FeedAccount[] | string {
  if (totalHeader === undefined || !/^\d{1,7}$/.test(totalHeader.trim())) return 'missing or malformed X-Clankwall-Total';
  const total = Number(totalHeader.trim());
  if (total === 0) return 'the list is empty';
  if (total > FEED.maxAccounts) return `more than ${FEED.maxAccounts} accounts announced`;
  if (text.length === 0) return 'empty response body';
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length !== total) return `line count ${lines.length} does not match X-Clankwall-Total ${total}`;
  const seen = new Set<string>();
  const out: FeedAccount[] = [];
  for (let i = 0; i < lines.length; i++) {
    let data: unknown;
    try {
      data = JSON.parse(lines[i]!);
    } catch {
      return `line ${i + 1} is not valid JSON`;
    }
    const a = account(data, `line ${i + 1}`);
    if (typeof a === 'string') return a;
    if (seen.has(a.id)) return `duplicate id ${a.id}`;
    seen.add(a.id);
    out.push(a);
  }
  return out;
}

async function getOnce(get: HttpGet, req: HttpRequest): Promise<HttpResponse | string> {
  try {
    return await get(req);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Download the list. `etag` is the accepted snapshot's ETag, sent as If-None-Match. */
export async function downloadFeed(get: HttpGet, clock: Clock, opts: { etag?: string } = {}): Promise<FeedResult> {
  const url = exportUrl();
  const headers: Record<string, string> = { Accept: 'application/x-ndjson' };
  if (opts.etag) headers['If-None-Match'] = opts.etag;
  const res = await getOnce(get, { url, timeoutMs: FEED.requestTimeoutMs, headers });
  if (typeof res === 'string') return withFallback(get, clock, `export: ${res}`);
  const moved = redirected(url, res.finalUrl);
  if (moved) return fail('inconsistent', `export: ${moved}`);
  if (res.status === 304) {
    if (!opts.etag) return fail('http', 'export: 304 without a conditional request');
    const out: FeedResult = { ok: true, kind: 'unchanged', fetchedAt: clock.now() };
    if (res.headers.etag && ETAG_RE.test(res.headers.etag)) out.etag = res.headers.etag;
    return out;
  }
  if (res.status !== 200) return withFallback(get, clock, `export: HTTP ${res.status}`);
  if (res.text.length > FEED.maxBodyChars) return fail('limits', 'export: response is larger than allowed');
  const snapshot = res.headers['x-clankwall-snapshot']?.trim();
  if (!snapshot || !SNAPSHOT_RE.test(snapshot)) return fail('schema', 'export: missing or malformed X-Clankwall-Snapshot');
  const parsed = parseExport(res.text, res.headers['x-clankwall-total']);
  if (typeof parsed === 'string') return fail('schema', `export: ${parsed}`);
  const feed: FeedList = { snapshot, total: parsed.length, accounts: parsed, fetchedAt: clock.now(), source: 'export' };
  const etag = res.headers.etag?.trim();
  if (etag && ETAG_RE.test(etag)) feed.etag = etag;
  return { ok: true, kind: 'list', feed };
}

async function withFallback(get: HttpGet, clock: Clock, why: string): Promise<FeedResult> {
  const r = await downloadPaged(get, clock);
  if (r.ok) return r;
  return fail(r.error.kind, `${why}; fallback ${r.error.message}`);
}

/* ------------------------------------------------------------------ */
/* Fallback: paged JSON API                                            */
/* ------------------------------------------------------------------ */

interface Page {
  snapshot: string;
  flag: string;
  total: number;
  nextCursor: string | null;
  next: string | null;
  accounts: FeedAccount[];
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= FEED.maxAccounts;
}

function parsePage(text: string): Page | string {
  if (text.length > FEED.maxBodyChars) return 'page larger than allowed';
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return 'page is not valid JSON';
  }
  if (!isObj(data)) return 'page is not a JSON object';
  const { snapshot, flag, total, count, next_cursor, next, accounts } = data;
  if (typeof snapshot !== 'string' || !SNAPSHOT_RE.test(snapshot)) return 'missing or malformed snapshot';
  if (flag !== FEED.flag) return `unexpected flag ${JSON.stringify(flag)}`;
  if (!isCount(total)) return 'missing or out-of-range total';
  if (!Array.isArray(accounts)) return 'accounts is not an array';
  if (!isCount(count) || count !== accounts.length) return 'count does not match accounts.length';
  if (next_cursor !== null && !isNumericId(next_cursor)) return 'malformed next_cursor';
  if (next !== null && typeof next !== 'string') return 'malformed next';
  if ((next === null) !== (next_cursor === null)) return 'next and next_cursor disagree';
  const parsed: FeedAccount[] = [];
  for (let i = 0; i < accounts.length; i++) {
    const a = account(accounts[i], `account #${i}`);
    if (typeof a === 'string') return a;
    parsed.push(a);
  }
  return { snapshot, flag, total, nextCursor: next_cursor as string | null, next: next as string | null, accounts: parsed };
}

/** Same origin, exact path, only expected parameters, pinned snapshot and the announced cursor. */
export function validateNextUrl(next: string, snapshot: string, cursor: string): string | { error: string } {
  let url: URL;
  try {
    url = new URL(next, FEED.origin);
  } catch {
    return { error: 'next link is not a URL' };
  }
  if (url.origin !== FEED.origin) return { error: `next link leaves ${FEED.origin}` };
  if (url.pathname !== FEED.pagedPath) return { error: `next link path ${url.pathname} is not ${FEED.pagedPath}` };
  if (url.username || url.password || url.hash) return { error: 'next link has credentials or fragment' };
  const allowed = new Set(['flag', 'limit', 'snapshot', 'cursor']);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) return { error: `next link has unexpected parameter ${key}` };
    if (url.searchParams.getAll(key).length !== 1) return { error: `next link repeats parameter ${key}` };
  }
  if (url.searchParams.get('flag') !== FEED.flag) return { error: 'next link changes the flag' };
  if (url.searchParams.get('snapshot') !== snapshot) return { error: 'next link changes the pinned snapshot' };
  if (url.searchParams.get('cursor') !== cursor) return { error: 'next link cursor differs from next_cursor' };
  const limit = url.searchParams.get('limit');
  if (limit !== null && !/^[1-9][0-9]{0,4}$/.test(limit)) return { error: 'next link has a malformed limit' };
  return url.toString();
}

type PagedAttempt = FeedResult | { restart: true };

async function downloadPaged(get: HttpGet, clock: Clock): Promise<FeedResult> {
  const started = clock.now();
  for (let attempt = 0; attempt <= FEED.maxPagedRestarts; attempt++) {
    const r = await pagedOnce(get, clock, started);
    if (!('restart' in r)) return r;
  }
  return fail('inconsistent', 'paged: snapshot kept changing (HTTP 409)');
}

async function pagedOnce(get: HttpGet, clock: Clock, started: number): Promise<PagedAttempt> {
  let url = firstPageUrl();
  let pinned: Page | null = null;
  let lastId: string | null = null;
  const seen = new Set<string>();
  const accounts: FeedAccount[] = [];
  for (let pages = 1; ; pages++) {
    if (pages > FEED.maxPages) return fail('limits', `paged: more than ${FEED.maxPages} pages`);
    if (clock.now() - started > FEED.totalTimeoutMs) return fail('limits', 'paged: download took too long');
    const res = await getOnce(get, { url, timeoutMs: FEED.requestTimeoutMs, headers: { Accept: 'application/json' } });
    if (typeof res === 'string') return fail('network', `paged page ${pages}: ${res}`);
    const moved = redirected(url, res.finalUrl);
    if (moved) return fail('inconsistent', `paged page ${pages}: ${moved}`);
    if (res.status === 409 && pinned) return { restart: true };
    if (res.status !== 200) return fail('http', `paged page ${pages}: HTTP ${res.status}`);
    const page = parsePage(res.text);
    if (typeof page === 'string') return fail('schema', `paged page ${pages}: ${page}`);
    if (!pinned) pinned = page;
    else if (page.snapshot !== pinned.snapshot || page.total !== pinned.total) return { restart: true };

    for (const a of page.accounts) {
      if (seen.has(a.id)) return fail('inconsistent', `paged page ${pages}: duplicate id ${a.id}`);
      if (lastId !== null && compareIds(a.id, lastId) <= 0) return fail('inconsistent', `paged page ${pages}: ids are not ascending`);
      seen.add(a.id);
      lastId = a.id;
      accounts.push(a);
    }
    if (accounts.length > pinned.total) return fail('inconsistent', `paged page ${pages}: more accounts than the announced total`);
    if (page.next === null) {
      if (accounts.length !== pinned.total) return fail('inconsistent', `paged: ${accounts.length} of ${pinned.total} announced accounts`);
      if (accounts.length === 0) return fail('schema', 'paged: the list is empty');
      return { ok: true, kind: 'list', feed: { snapshot: pinned.snapshot, total: pinned.total, accounts, fetchedAt: clock.now(), source: 'paged' } };
    }
    const cursor = page.nextCursor as string;
    if (page.accounts.length === 0) return fail('inconsistent', `paged page ${pages}: empty page with a next link`);
    if (lastId !== null && compareIds(cursor, lastId) < 0) return fail('inconsistent', `paged page ${pages}: cursor is behind the last id`);
    const nextUrl = validateNextUrl(page.next, pinned.snapshot, cursor);
    if (typeof nextUrl !== 'string') return fail('inconsistent', `paged page ${pages}: ${nextUrl.error}`);
    if (nextUrl === url) return fail('inconsistent', `paged page ${pages}: cursor loop`);
    url = nextUrl;
  }
}

/** Levels' JSON envelope announces the total before filtering. Never persist reply evidence. */
export function parseLevels(text: string): FeedAccount[] | string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return 'invalid JSON';
  }
  if (!isObj(data) || !isCount(data.total) || !Array.isArray(data.accounts) || data.total !== data.accounts.length) {
    return 'missing or inconsistent account total';
  }
  const seen = new Set<string>();
  const confirmed: FeedAccount[] = [];
  for (const [i, row] of data.accounts.entries()) {
    const where = `account #${i + 1}`;
    if (!isObj(row) || typeof row.status !== 'string' || !row.status) return `${where} has no status`;
    const a = account(row, where);
    if (typeof a === 'string') return a;
    if (seen.has(a.id)) return `duplicate id ${a.id}`;
    seen.add(a.id);
    if (row.status !== 'confirmed') continue;
    if (!Array.isArray(row.evidence) || !row.evidence.some(isObj)) return `${where} lacks confirmation evidence`;
    confirmed.push(a);
  }
  return confirmed.length ? confirmed : 'no confirmed accounts';
}

/**
 * Only the merged membership is stored. A 304 can validate it only when BOTH
 * sources are unchanged. Otherwise we need both bodies to recompute overlaps.
 */
export async function downloadCombinedFeed(get: HttpGet, clock: Clock, accepted?: FeedSnapshotInfo): Promise<FeedResult> {
  const levelsTag = accepted?.etag && accepted.levels?.etag;
  let clank = await downloadFeed(get, clock, levelsTag ? { etag: accepted.etag } : {});
  if (!clank.ok) return clank;

  const url = FEED.levelsUrl;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (clank.kind === 'unchanged' && levelsTag) headers['If-None-Match'] = levelsTag;
  const res = await getOnce(get, { url, timeoutMs: FEED.requestTimeoutMs, headers });
  if (typeof res === 'string') return fail('network', `Levels: ${res}`);
  const moved = redirected(url, res.finalUrl);
  if (moved) return fail('inconsistent', `Levels: ${moved}`);
  if (res.status === 304 && clank.kind === 'unchanged' && levelsTag) return { ok: true, kind: 'unchanged', fetchedAt: clock.now() };
  if (res.status !== 200) return fail('http', `Levels: HTTP ${res.status}`);
  if (res.text.length > FEED.maxBodyChars) return fail('limits', 'Levels: response is larger than allowed');
  const confirmed = parseLevels(res.text);
  if (typeof confirmed === 'string') return fail('schema', `Levels: ${confirmed}`);

  if (clank.kind === 'unchanged') clank = await downloadFeed(get, clock);
  if (!clank.ok) return clank;
  if (clank.kind === 'unchanged') return fail('http', 'Clankwall: expected a full list');
  const feed = clank.feed;
  const ids = new Set(feed.accounts.map((a) => a.id));
  const extra = confirmed.filter((a) => !ids.has(a.id));
  const total = feed.total + extra.length;
  if (total > FEED.maxAccounts) return fail('limits', `combined list exceeds ${FEED.maxAccounts} accounts`);
  const levels: LevelsInfo = { confirmed: confirmed.length, extra: extra.length };
  const etag = res.headers.etag?.trim();
  if (etag && ETAG_RE.test(etag)) levels.etag = etag;
  return { ok: true, kind: 'list', feed: { ...feed, levels, total, accounts: feed.accounts.concat(extra), fetchedAt: clock.now() } };
}
