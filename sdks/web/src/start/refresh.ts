/**
 * The options about results (spec/result-cache.md section 2), and the loads
 * that they start: at a timer, when the page is visible again, and when the
 * network is back (section 7). Without these options a page loads as in 3.1.
 */
import type { FireweaveWebRuntime } from '../index.js';

export interface ResultCacheOptions {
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
   * page: 30 seconds to 24 hours. Default 0: no timer.
   */
  readonly refreshIntervalMs?: number;
  /** How long last known results are used when a load fails, and how much is stored. */
  readonly cache?: ResultCacheOptions;
}

export interface ResolvedResults {
  readonly refreshIntervalMs: number;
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
  const cache = options.cache ?? {};
  const refreshIntervalMs =
    options.refreshIntervalMs === 0 ? 0 : (within('refreshIntervalMs (if not 0)', options.refreshIntervalMs, MINUTE / 2, DAY) ?? 0);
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
    maxAgeMs: maxAgeMs ?? Math.max(DAY, 2 * refreshIntervalMs),
    maxAgeForMs,
    maxBytes: within('cache.maxBytes', cache.maxBytes, 1, Number.MAX_SAFE_INTEGER) ?? 1_000_000,
    problems,
  };
}

export interface KeepFreshOptions {
  readonly runtime: FireweaveWebRuntime;
  readonly refreshIntervalMs: number;
  /** Runs a load after the identity changes that are under way. */
  readonly serialized: <T>(task: () => Promise<T>) => Promise<T>;
}

/** Starts after the first load. Returns the function that ends it. */
export function keepFresh({ runtime, refreshIntervalMs, serialized }: KeepFreshOptions): () => void {
  const isVisible = (): boolean => document.visibilityState !== 'hidden';
  let visible = isVisible();
  let stopped = false;
  let failed = runtime.getState() !== 'READY';
  let timer: ReturnType<typeof setTimeout> | undefined;

  const load = (): void => {
    serialized(async () => {
      if (!stopped && visible) await runtime.refresh({ quiet: true });
    }).catch(() => undefined);
  };
  const restartTimer = (): void => {
    clearTimeout(timer);
    if (visible) timer = setTimeout(load, refreshIntervalMs);
  };
  const stopLoads = runtime.onLoad(({ ok }) => {
    failed = !ok;
    restartTimer();
  });
  const onVisibility = (): void => {
    if (isVisible() === visible) return;
    visible = !visible;
    if (visible) load();
    else clearTimeout(timer);
  };
  const onOnline = (): void => {
    if (failed) load();
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', onOnline);
  restartTimer();

  return () => {
    stopped = true;
    clearTimeout(timer);
    stopLoads();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', onOnline);
  };
}
