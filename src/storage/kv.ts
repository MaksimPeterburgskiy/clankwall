/**
 * Minimal async key/value interface over userscript-manager storage
 * (script-private, survives reloads, shared between tabs of one profile).
 * Values are JSON strings so corruption is detectable on read.
 */

export type ChangeListener = (key: string, newValue: string | undefined, remote: boolean) => void;

export interface KV {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(): Promise<string[]>;
  /** Subscribe to changes of one key (remote = written by another tab). */
  watch(key: string, listener: ChangeListener): void;
}

interface GMApi {
  getValue(key: string, def?: unknown): Promise<unknown>;
  setValue(key: string, value: unknown): Promise<void>;
  deleteValue(key: string): Promise<void>;
  listValues(): Promise<string[]>;
}

type AddListener = (key: string, cb: (key: string, oldValue: unknown, newValue: unknown, remote: boolean) => void) => unknown;

/** Tampermonkey-backed storage (GM.* promise API + GM_addValueChangeListener). */
export function createGMKV(gm: GMApi, addListener: AddListener | undefined): KV {
  return {
    async get(key) {
      const v = await gm.getValue(key, undefined);
      if (v === undefined || v === null) return undefined;
      if (typeof v !== 'string') throw new Error(`storage value ${key} is not a string`);
      return v;
    },
    set: (key, value) => gm.setValue(key, value),
    delete: (key) => gm.deleteValue(key),
    list: () => gm.listValues(),
    watch(key, listener) {
      if (!addListener) return;
      addListener(key, (k, _old, nv, remote) => listener(k, typeof nv === 'string' ? nv : undefined, remote));
    },
  };
}
