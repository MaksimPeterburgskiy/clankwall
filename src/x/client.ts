/** X web requests follow OnBloque’s src/infra/xClient.ts (MIT).
 * These endpoints are undocumented. Stop on unrecognized responses.
 */
import { RATES } from '../config.ts';
import { HANDLE_RE, isNumericId } from '../util/ids.ts';
import type { Clock } from '../util/time.ts';

const X_ORIGIN = 'https://x.com';
/** The x.com web client's public bearer token (same value in OnBloque and other clients). */
const X_WEB_BEARER =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

export const X_ENDPOINTS = {
  lookup: `${X_ORIGIN}/i/api/1.1/friendships/lookup.json`,
  block: `${X_ORIGIN}/i/api/1.1/blocks/create.json`,
  unblock: `${X_ORIGIN}/i/api/1.1/blocks/destroy.json`,
} as const;

/** Connection tokens seen in friendships/lookup. At least one must be present per entry. */
const KNOWN_CONNECTIONS = new Set([
  'none',
  'following',
  'following_requested',
  'followed_by',
  'blocking',
  'muting',
  'blocked_by',
  'following_received',
]);

export interface XRateInfo {
  /** ms epoch from x-rate-limit-reset, as sent (plausibility is judged by the caller). */
  resetAt?: number;
  /** From Retry-After. */
  retryAfterMs?: number;
}

/**
 * Response table:
 *  rate_limit  HTTP 429 or code 88                 → cooldown, then resume
 *  gone        code 50 or 17 (not found), 63 (suspended) → mark target gone, continue
 *  auth        HTTP 401, code 32 or 353, no CSRF cookie  → stop
 *  account     code 326, 64 or 226                 → stop and notify
 *  unknown     any other 403, 404 without 50/17, 200 with an unexpected body,
 *              redirects and every other status    → stop and notify
 *  transient   network error, timeout, 5xx         → reconcile, back off 1/5/30 min
 */
type XFailKind = 'rate_limit' | 'gone' | 'auth' | 'account' | 'unknown' | 'transient';

export interface XFail {
  kind: XFailKind;
  status: number;
  codes: number[];
  message: string;
  /** For writes: X may have applied the change although we saw no confirmation. */
  maybeApplied: boolean;
  rate: XRateInfo;
}

type XResult<T> = { ok: true; value: T } | { ok: false; error: XFail };

export interface Relationship {
  id: string;
  screenName?: string;
  blocking: boolean;
}

export interface XApi {
  /** IDs missing from the result were not returned by X (deleted, suspended, …). */
  lookup(ids: string[]): Promise<XResult<Map<string, Relationship>>>;
  block(id: string): Promise<XResult<{ id: string }>>;
  unblock(id: string): Promise<XResult<{ id: string }>>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

interface XClientDeps {
  fetch: FetchLike;
  /** Read the CSRF cookie right before each request. */
  csrf: () => string | null;
  clock: Clock;
  timeoutMs?: number;
  language?: string;
}

function parseErrorCodes(text: string): number[] {
  try {
    const data = JSON.parse(text) as { errors?: unknown };
    if (Array.isArray(data?.errors)) {
      return data.errors.map((e) => Number((e as { code?: unknown })?.code)).filter((n) => Number.isFinite(n));
    }
  } catch {
    /* not JSON */
  }
  return [];
}

export function parseRateHeaders(headers: Headers, now: number): XRateInfo {
  const info: XRateInfo = {};
  const reset = headers.get('x-rate-limit-reset');
  if (reset !== null && /^\d{1,12}$/.test(reset.trim())) info.resetAt = Number(reset.trim()) * 1000;
  const ra = headers.get('retry-after');
  if (ra !== null) {
    const t = ra.trim();
    if (/^\d{1,9}$/.test(t)) info.retryAfterMs = Number(t) * 1000;
    else {
      const d = Date.parse(t);
      if (Number.isFinite(d)) info.retryAfterMs = d - now;
    }
  }
  return info;
}

/** Classify a response that is not a recognised success. */
export function classifyFailure(status: number, text: string, rate: XRateInfo, isWrite: boolean): XFail {
  const codes = parseErrorCodes(text);
  const has = (...c: number[]) => c.some((x) => codes.includes(x));
  const mk = (kind: XFailKind, message: string, maybeApplied = false): XFail => ({ kind, status, codes, message, maybeApplied, rate });
  if (status === 429 || has(88)) return mk('rate_limit', 'X rate limit reached');
  if (has(326)) return mk('account', 'X reports the account is temporarily locked (code 326)');
  if (has(64)) return mk('account', 'X reports the account is suspended (code 64)');
  if (has(226)) return mk('account', 'X flagged the request as possibly automated (code 226)');
  if (status === 401 || has(32, 353)) return mk('auth', `X session or CSRF check failed (HTTP ${status}${codes.length ? `, code ${codes.join(',')}` : ''})`);
  if (has(50, 17)) return mk('gone', 'target account not found');
  if (has(63)) return mk('gone', 'target account suspended');
  if (status >= 500 && status <= 599) return mk('transient', `X answered HTTP ${status}`, isWrite);
  return mk('unknown', `unexpected X response: HTTP ${status}${codes.length ? ` (codes ${codes.join(',')})` : ''}`);
}

export function createXClient(deps: XClientDeps): XApi {
  const timeoutMs = deps.timeoutMs ?? RATES.requestTimeoutMs;

  function headers(csrf: string, form: boolean): Record<string, string> {
    const h: Record<string, string> = {
      authorization: X_WEB_BEARER,
      'x-csrf-token': csrf,
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'x-twitter-client-language': deps.language ?? 'en',
    };
    if (form) h['content-type'] = 'application/x-www-form-urlencoded';
    return h;
  }

  type Raw = { status: number; text: string; rate: XRateInfo };
  const fail = (kind: XFailKind, status: number, message: string, maybeApplied: boolean, rate: XRateInfo = {}): XFail => ({
    kind,
    status,
    codes: [],
    message,
    maybeApplied,
    rate,
  });

  async function send(method: 'GET' | 'POST', url: string, body: string | undefined): Promise<Raw | XFail> {
    const isWrite = method === 'POST';
    const csrf = deps.csrf();
    if (!csrf) return fail('auth', 0, 'CSRF cookie (ct0) is not readable; request not sent', false);
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    try {
      const init: RequestInit = {
        method,
        headers: headers(csrf, isWrite),
        credentials: 'include',
        cache: 'no-store',
        redirect: 'manual',
        signal: ctrl.signal,
      };
      if (body !== undefined) init.body = body;
      const res = await deps.fetch(url, init);
      const rate = parseRateHeaders(res.headers, deps.clock.now());
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        return fail('unknown', res.status, 'X redirected an API request', false, rate);
      }
      const text = await res.text();
      if (text.length > RATES.maxResponseChars) return fail('unknown', res.status, 'response body is unexpectedly large', isWrite, rate);
      return { status: res.status, text, rate };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail('transient', 0, timedOut ? `no response within ${Math.round(timeoutMs / 1000)}s` : `network error: ${msg}`, isWrite);
    } finally {
      clearTimeout(timer);
    }
  }

  const isFail = (v: Raw | XFail): v is XFail => 'kind' in v;
  const unexpected = (raw: Raw, message: string, isWrite: boolean): { ok: false; error: XFail } => ({
    ok: false,
    error: fail('unknown', raw.status, message, isWrite, raw.rate),
  });

  async function write(endpoint: 'block' | 'unblock', id: string): Promise<XResult<{ id: string }>> {
    if (!isNumericId(id)) throw new Error('refusing to send a write for a malformed id');
    const raw = await send('POST', X_ENDPOINTS[endpoint], `user_id=${encodeURIComponent(id)}`);
    if (isFail(raw)) return { ok: false, error: raw };
    if (raw.status !== 200) return { ok: false, error: classifyFailure(raw.status, raw.text, raw.rate, true) };
    let data: unknown;
    try {
      data = JSON.parse(raw.text);
    } catch {
      return unexpected(raw, `${endpoint}: HTTP 200 with a non-JSON body`, true);
    }
    const idStr = (data as { id_str?: unknown } | null)?.id_str;
    if (typeof idStr !== 'string' || idStr !== id) return unexpected(raw, `${endpoint}: HTTP 200 body does not name the requested account`, true);
    return { ok: true, value: { id } };
  }

  return {
    async lookup(ids) {
      if (ids.length === 0 || ids.length > RATES.lookupBatchMax || !ids.every(isNumericId)) {
        throw new Error('lookup needs 1..100 numeric ids');
      }
      const wanted = new Set(ids);
      const raw = await send('GET', `${X_ENDPOINTS.lookup}?user_id=${ids.join(',')}`, undefined);
      if (isFail(raw)) return { ok: false, error: raw };
      if (raw.status !== 200) {
        const err = classifyFailure(raw.status, raw.text, raw.rate, false);
        // 404 + code 17/50 ("No user matches"): none of the requested IDs exist.
        if (err.kind === 'gone' && raw.status === 404) return { ok: true, value: new Map() };
        if (err.kind === 'gone') return unexpected(raw, `friendships/lookup: HTTP ${raw.status} with a not-found code`, false);
        return { ok: false, error: err };
      }
      let data: unknown;
      try {
        data = JSON.parse(raw.text);
      } catch {
        return unexpected(raw, 'friendships/lookup: non-JSON body', false);
      }
      if (!Array.isArray(data)) return unexpected(raw, 'friendships/lookup: body is not an array', false);
      const out = new Map<string, Relationship>();
      for (const item of data) {
        const u = item as { id_str?: unknown; screen_name?: unknown; connections?: unknown } | null;
        if (!u || typeof u.id_str !== 'string' || !wanted.has(u.id_str)) {
          return unexpected(raw, 'friendships/lookup: entry for an account that was not requested', false);
        }
        if (out.has(u.id_str)) return unexpected(raw, 'friendships/lookup: duplicate entry', false);
        if (!Array.isArray(u.connections) || !u.connections.every((c) => typeof c === 'string')) {
          return unexpected(raw, 'friendships/lookup: connections missing', false);
        }
        const conns = u.connections as string[];
        if (!conns.some((c) => KNOWN_CONNECTIONS.has(c))) {
          return unexpected(raw, `friendships/lookup: unrecognised connections ${JSON.stringify(conns).slice(0, 80)}`, false);
        }
        const rel: Relationship = {
          id: u.id_str,
          blocking: conns.includes('blocking'),
        };
        if (typeof u.screen_name === 'string' && HANDLE_RE.test(u.screen_name)) rel.screenName = u.screen_name;
        out.set(u.id_str, rel);
      }
      return { ok: true, value: out };
    },

    block: (id) => write('block', id),
    unblock: (id) => write('unblock', id),
  };
}
