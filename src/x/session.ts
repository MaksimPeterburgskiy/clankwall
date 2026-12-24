/** The CSRF token and signed-in account ID come from the current tab’s cookies. */
import { NUMERIC_ID_RE } from '../util/ids.ts';

function readCookie(cookieString: string, name: string): string | null {
  for (const part of cookieString.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** Raw twid value ("u%3D123", "\"u=123\"") → numeric ID string, or null. */
export function parseTwid(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let v = raw.trim().replace(/^"|"$/g, '');
  try {
    v = decodeURIComponent(v);
  } catch {
    return null;
  }
  const m = /^u=(\d{1,20})$/.exec(v.replace(/^"|"$/g, ''));
  return m && NUMERIC_ID_RE.test(m[1]!) ? m[1]! : null;
}

interface SessionCookies {
  ownerId: string | null;
  csrf: string | null;
}

export function readSession(cookieString: string): SessionCookies {
  const ct0 = readCookie(cookieString, 'ct0');
  let csrf: string | null = null;
  if (ct0) {
    try {
      csrf = decodeURIComponent(ct0);
    } catch {
      csrf = null;
    }
  }
  if (csrf !== null && !/^[A-Za-z0-9]{16,256}$/.test(csrf)) csrf = null;
  return { ownerId: parseTwid(readCookie(cookieString, 'twid')), csrf };
}
