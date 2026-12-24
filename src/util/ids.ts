/** X numeric user IDs as decimal strings (never numbers: they exceed 2^53). */
export const NUMERIC_ID_RE = /^[1-9][0-9]{0,19}$/;
export const HANDLE_RE = /^[A-Za-z0-9_]{1,50}$/;

export function isNumericId(v: unknown): v is string {
  return typeof v === 'string' && NUMERIC_ID_RE.test(v);
}

/** Numeric comparison of decimal ID strings without precision loss. */
export function compareIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function randomId(bytes = 12): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function parseIdList(text: string): { ids: string[]; invalid: string[] } {
  const ids = new Set<string>();
  const invalid: string[] = [];
  for (const tok of text.split(/[\s,;]+/)) {
    if (!tok) continue;
    if (isNumericId(tok)) ids.add(tok);
    else invalid.push(tok);
  }
  return { ids: [...ids].sort(compareIds), invalid };
}
