/** Parse a raw response-header block (XMLHttpRequest.getAllResponseHeaders style) into lower-case names. */
export function parseHeaderBlock(raw: string | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const line of raw.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    if (!k) continue;
    out[k] = k in out ? `${out[k]}, ${v}` : v;
  }
  return out;
}
