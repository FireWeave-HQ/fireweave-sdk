/**
 * The options about results (spec/result-cache.md section 2), and the loads
 * that they start: at a timer, when the page is visible again, when the network
 * is back (section 7), and after a message of the stream (section 8). Without these options a page loads as in 3.1.
 */
import type { ChangeStream, ChangeStreamOptions, FireweaveWebRuntime } from '../index.js';

export interface ResultCacheOptions {
  /** After a failed load reads give your default, not the last known results, and no results are stored in localStorage. Default false. */
  readonly disabled?: boolean;
  /** How long a result is used after a failed load. Default 24 hours, or two `refreshIntervalMs` if that is more; 1 minute to 30 days, and more than `refreshIntervalMs`. */
  readonly maxAgeMs?: number;
  /** Another `maxAgeMs` for single control points, by key. */
  readonly maxAgeForMs?: Readonly<Record<string, number>>;
  /** The largest record of results in localStorage. Default 1,000,000. Larger results stay in memory only. */
  readonly maxBytes?: number;
}

export interface ResultOptions {
  /**
   * Load all control points again at this interval, while a person can see the
   * page: 30 seconds to 24 hours. Default 0: no timer (5 minutes with `stream`).
   */
  readonly refreshIntervalMs?: number;
  /**
   * Keep one connection to fw-server that announces each change, while a person
   * can see the page, and load the changed control points. Default false. It
   * also sets `refreshIntervalMs` to 5 minutes, if you do not, for a message
   * that got lost.
   */
  readonly stream?: boolean;
  /** How long last known results are used when a load fails, and how much is stored. */
  readonly cache?: ResultCacheOptions;
}

export interface ResolvedResults {
  readonly refreshIntervalMs: number;
  readonly stream: boolean;
  readonly disabled: boolean;
  readonly maxAgeMs: number;
  readonly maxAgeForMs: ReadonlyMap<string, number>;
  readonly maxBytes: number;
  /** One text for each option with a wrong value; its default applies (RC-10). */
  readonly problems: readonly string[];
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function resolveResults(options: ResultOptions): ResolvedResults {
  const problems: string[] = [];
  const within = (name: string, value: unknown, min: number, max: number): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value === 'number' && value >= min && value <= max) return value;
    problems.push(`${name} must be a number from ${min} to ${max}`);
    return undefined;
  };
  const stream = options.stream === true;
  if (options.stream !== undefined && typeof options.stream !== 'boolean') problems.push('stream must be true or false');
  const cache = options.cache ?? {};
  if (cache.disabled !== undefined && typeof cache.disabled !== 'boolean') problems.push('cache.disabled must be true or false');
  const refreshIntervalMs =
    options.refreshIntervalMs === 0 ? 0 : (within('refreshIntervalMs (if not 0)', options.refreshIntervalMs, MINUTE / 2, DAY) ?? (stream ? 5 * MINUTE : 0));
  let maxAgeMs = within('cache.maxAgeMs', cache.maxAgeMs, MINUTE, 30 * DAY);
  if (maxAgeMs !== undefined && maxAgeMs <= refreshIntervalMs) {
    problems.push('cache.maxAgeMs must be more than refreshIntervalMs, or a result is too old at its first failed refresh');
    maxAgeMs = undefined;
  }
  const maxAgeForMs = new Map<string, number>();
  for (const [key, value] of Object.entries(cache.maxAgeForMs ?? {})) {
    const ms = within(`cache.maxAgeForMs['${key}']`, value, MINUTE, 30 * DAY);
    if (ms !== undefined) maxAgeForMs.set(key, ms);
  }
  return {
    refreshIntervalMs,
    stream,
    disabled: cache.disabled === true,
    maxAgeMs: maxAgeMs ?? Math.max(DAY, 2 * refreshIntervalMs),
    maxAgeForMs,
    maxBytes: within('cache.maxBytes', cache.maxBytes, 1, Number.MAX_SAFE_INTEGER) ?? 1_000_000,
    problems,
  };
}

export interface KeepFreshOptions {
  readonly runtime: FireweaveWebRuntime;
  /** 0: no timer. */
  readonly refreshIntervalMs: number;
  readonly openStream?: ((handlers: Pick<ChangeStreamOptions, 'onOpen' | 'onChange'>) => ChangeStream) | undefined;
  /** Resolves after the identity changes that are under way. */
  readonly settled: () => Promise<unknown>;
}

/** Starts after the first load. Returns the function that ends it. */
export function keepFresh({ runtime, refreshIntervalMs, openStream, settled }: KeepFreshOptions): () => void {
  const isVisible = (): boolean => document.visibilityState !== 'hidden';
  let visible = isVisible();
  let failed = runtime.getState() !== 'READY';
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Wall-clock time of the last load of all control points. */
  let loadedAt = Date.now();
  /** What the next load asks for; undefined when none is needed. */
  let named: Set<string> | 'all' | undefined;
  let isLoading = false;
  let spread: ReturnType<typeof setTimeout> | undefined;

  const name = (keys: readonly string[] | undefined): void => {
    named = keys === undefined || named === 'all' ? 'all' : new Set([...(named ?? []), ...keys]);
  };
  /**
   * One load at a time; what is named while it runs is one load after it. It
   * waits for the identity changes, and they never wait for it: their load
   * makes its answer count for nothing.
   */
  const run = async (): Promise<void> => {
    clearTimeout(spread);
    spread = undefined;
    if (isLoading) return;
    isLoading = true;
    while (named !== undefined && spread === undefined) {
      await settled();
      const keys = named;
      named = undefined;
      if (visible) await runtime.refresh({ quiet: true, ...(keys !== 'all' ? { controlPointKeys: [...keys] } : {}) }).catch(() => undefined);
    }
    isLoading = false;
  };
  const load = (): void => {
    name(undefined);
    void run();
  };
  const startTimer = (ms: number): void => {
    clearTimeout(timer);
    if (refreshIntervalMs > 0) timer = setTimeout(() => load(), ms);
  };
  const stopLoads = runtime.onLoad(({ ok, all }) => {
    failed = !ok;
    // Not after a load of given keys: a lost message about another control point must have an end (RC-26).
    if (!all) return;
    loadedAt = Date.now();
    startTimer(refreshIntervalMs);
  });
  const stream = openStream?.({
    onOpen(isAtOnce) {
      // An opening at once missed no message since the last load, or since the load that runs (ST-4).
      if (!isAtOnce || (failed && !isLoading)) load();
    },
    onChange(keys, spreadMs) {
      if (keys?.length === 0) return;
      name(keys);
      spread ??= setTimeout(() => void run(), Math.random() * spreadMs);
    },
  });
  const onVisibility = (): void => {
    if (isVisible() === visible) return;
    visible = !visible;
    if (visible) {
      const age = Date.now() - loadedAt;
      // With a stream always: a message can be lost. Without one, only when the timer would have run (RC-32).
      if (stream === undefined && age >= 0 && age < refreshIntervalMs) startTimer(refreshIntervalMs - age);
      else load();
      stream?.open();
    } else {
      clearTimeout(timer);
      stream?.close();
    }
  };
  const onOnline = (): void => {
    if (!failed) return;
    if (visible) load();
    else loadedAt = 0; // the load runs when the page is visible again
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', onOnline);
  startTimer(refreshIntervalMs);
  if (visible) stream?.open();

  return () => {
    clearTimeout(timer);
    clearTimeout(spread);
    stream?.close();
    stopLoads();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', onOnline);
  };
}
