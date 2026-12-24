import { COORD } from './config.ts';
import { getLockManager, Leadership, type Role } from './coord/leader.ts';
import { Engine } from './engine/worker.ts';
import type { HttpGet } from './feed/download.ts';
import { createGMKV } from './storage/kv.ts';
import { mountPanel } from './ui/panel.ts';
import { parseHeaderBlock } from './util/headers.ts';
import { randomId } from './util/ids.ts';
import { realClock } from './util/time.ts';
import { createXClient } from './x/client.ts';
import { readSession } from './x/session.ts';

interface GMXhrResponse {
  status: number;
  finalUrl?: string;
  responseHeaders?: string;
  responseText: string;
}
interface GMXhrDetails {
  method: 'GET';
  url: string;
  anonymous: boolean;
  timeout: number;
  headers: Record<string, string>;
  onload: (r: GMXhrResponse) => void;
  onerror: (r: unknown) => void;
  ontimeout: () => void;
  onabort: () => void;
}
declare const GM: {
  getValue(key: string, def?: unknown): Promise<unknown>;
  setValue(key: string, value: unknown): Promise<void>;
  deleteValue(key: string): Promise<void>;
  listValues(): Promise<string[]>;
  xmlHttpRequest(details: GMXhrDetails): unknown;
  registerMenuCommand(caption: string, fn: () => void): unknown;
  notification(details: { title: string; text: string; silent?: boolean }): unknown;
};
declare const GM_addValueChangeListener:
  | ((key: string, cb: (key: string, oldValue: unknown, newValue: unknown, remote: boolean) => void) => unknown)
  | undefined;

const LOG = '[Clankwall]';

/** Swallow a rejected promise (GM.* calls may return one). */
function quiet(v: unknown): void {
  if (v && typeof (v as Promise<unknown>).catch === 'function') (v as Promise<unknown>).catch(() => undefined);
}

/** Credential-less GET to either list host through the userscript manager (cross-origin, @connect). */
const gmGet: HttpGet = (req) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    // Belt and braces: settle even if the manager never calls back.
    const timer = setTimeout(() => finish(() => reject(new Error('timeout'))), req.timeoutMs + 2000);
    quiet(
      GM.xmlHttpRequest({
        method: 'GET',
        url: req.url,
        anonymous: true,
        timeout: req.timeoutMs,
        headers: { Accept: 'application/x-ndjson, application/json;q=0.9', ...(req.headers ?? {}) },
        onload: (r) =>
          finish(() =>
            resolve({
              status: r.status,
              ...(r.finalUrl ? { finalUrl: r.finalUrl } : {}),
              headers: parseHeaderBlock(r.responseHeaders),
              text: r.responseText ?? '',
            }),
          ),
        onerror: () => finish(() => reject(new Error('network error'))),
        ontimeout: () => finish(() => reject(new Error('timeout'))),
        onabort: () => finish(() => reject(new Error('aborted'))),
      }),
    );
  });

function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  (document.body ?? document.documentElement).append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const ROLE_TEXT: Record<Role, string> = {
  waiting: 'Another X tab is running Clankwall. You can pause it here.',
  confirming: 'Taking over from another tab. This can take up to 3 minutes.',
  leader: '',
  conflict: '',
  unavailable: '',
};

function start(): void {
  if (window.top !== window.self) return;
  const clock = realClock;
  const kv = createGMKV(GM, typeof GM_addValueChangeListener === 'function' ? GM_addValueChangeListener : undefined);
  const x = createXClient({
    fetch: (url, init) => fetch(url, init),
    csrf: () => readSession(document.cookie).csrf,
    clock,
    language: (document.documentElement.lang || 'en').slice(0, 5),
  });
  const leadership = new Leadership(getLockManager(navigator), kv, clock, randomId(8));
  const engine = new Engine({
    kv,
    clock,
    cookies: () => document.cookie,
    path: () => location.pathname,
    x,
    feedGet: gmGet,
    confirmLeader: () => leadership.beat(),
    notify: (title, text) => quiet(GM.notification({ title, text })),
  });

  const panel = mountPanel(engine, {
    doc: document,
    confirm: (m) => window.confirm(m),
    download,
    now: () => clock.now(),
  });
  quiet(GM.registerMenuCommand('Open Clankwall panel', () => panel.open()));
  quiet(GM.registerMenuCommand('Pause Clankwall', () => void engine.pause().then((r) => console.info(LOG, r.message))));

  const syncRole = () => engine.setRole(leadership.role, leadership.message || ROLE_TEXT[leadership.role]);
  leadership.onChange(syncRole);
  syncRole();
  leadership.start();
  setInterval(() => void leadership.beat().catch(() => undefined), COORD.heartbeatMs);
  addEventListener('pagehide', () => void leadership.stop());
  addEventListener('pageshow', (e) => {
    if (e.persisted) leadership.start();
  });

  // x.com is a single-page app: re-check the route and account on navigation and wake.
  let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      engine.nudge();
    }
  }, 2000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void leadership.beat().catch(() => undefined);
      engine.nudge();
    }
  });
  addEventListener('online', () => engine.nudge());

  void (async () => {
    for (;;) {
      const delay = await engine.tick();
      await engine.sleep(delay);
    }
  })().catch((e: unknown) => console.error(LOG, 'engine loop ended', e));
}

try {
  start();
} catch (e) {
  console.error(LOG, 'failed to start', e);
}
