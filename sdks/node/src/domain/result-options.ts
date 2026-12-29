/** The options of the result cache and the stream (spec/result-cache.md section 2). */
import { FireweaveError } from './errors.js';
import { validateControlPointKey, type Validated } from './validation.js';

export interface ResultCacheOptions {
  /** Keep no results: each read is a call, and after a failed call it gives your default. Not with `refreshIntervalMs` or `stream`. Default false. */
  readonly disabled?: boolean;
  /** How long a result is used after a failed call. Default 24 hours, or two `refreshIntervalMs` if that is more; 1 minute to 30 days, and more than `refreshIntervalMs`. */
  readonly maxAgeMs?: number;
  /** Another `maxAgeMs` for single control points, by key. */
  readonly maxAgeForMs?: Readonly<Record<string, number>>;
  /** Number of results in memory: one for each target (with its attributes) and control point. Default 10,000: about 50 users with 200 control points each. */
  readonly maxEntries?: number;
  /** Size of the results in memory. Default 10,000,000. */
  readonly maxBytes?: number;
}

export interface ResultOptions {
  /**
   * How long a read uses a result from memory. Default 0: one call for each
   * read (30 seconds with `stream`). Otherwise 30 seconds to 24 hours: a change then arrives at the first
   * read after that time, or sooner with `stream`.
   */
  readonly refreshIntervalMs?: number;
  /**
   * Keep one connection to fw-server that announces each change, so a result
   * is asked again about 1 second after its change. Default false. It also sets
   * `refreshIntervalMs` to 30 seconds, if you do not. An open stream keeps the process alive until
   * `shutdown()`; only with `start()` on Node can the process still exit by itself.
   */
  readonly stream?: boolean;
  /** The limits of the results in memory, which reads use when a call fails. */
  readonly cache?: ResultCacheOptions;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** The shortest refresh interval, the one of `stream` alone, and the longest wait after a failed call. */
export const SHORTEST_REFRESH_MS = 30_000;

export const DEFAULT_MAX_AGE_MS = DAY;
export const DEFAULT_MAX_ENTRIES = 10_000;
export const DEFAULT_MAX_BYTES = 10_000_000;

/**
 * RC-10: a value outside the limits is a Configuration error that names the
 * option. The result has the refresh interval that applies.
 * @internal For the start profile.
 */
export function validateResultOptions<T extends ResultOptions>(options: T): Validated<T & { readonly refreshIntervalMs: number }> {
  const problems: string[] = [];
  const range = (name: string, value: unknown, min: number, max: number): void => {
    if (typeof value === 'number' && value >= min && value <= max) return;
    problems.push(`${name} must be a number from ${min} to ${max}`);
  };
  const { refreshIntervalMs, stream, cache } = options;
  if (stream !== undefined && typeof stream !== 'boolean') problems.push('stream must be true or false');
  if (refreshIntervalMs !== undefined && refreshIntervalMs !== 0) range('refreshIntervalMs (if not 0)', refreshIntervalMs, SHORTEST_REFRESH_MS, DAY);
  if (cache?.maxAgeMs !== undefined) range('cache.maxAgeMs', cache.maxAgeMs, MINUTE, 30 * DAY);
  for (const [key, value] of Object.entries(cache?.maxAgeForMs ?? {})) {
    if (!validateControlPointKey(key).ok) problems.push('cache.maxAgeForMs has a key that is not a control point key');
    range(`cache.maxAgeForMs['${key}']`, value, MINUTE, 30 * DAY);
  }
  const interval = refreshIntervalMs ?? (stream === true ? SHORTEST_REFRESH_MS : 0);
  if (cache?.maxAgeMs !== undefined && interval >= cache.maxAgeMs) {
    problems.push('cache.maxAgeMs must be more than refreshIntervalMs, or a result is too old at its first failed refresh');
  }
  if (cache?.disabled !== undefined && typeof cache.disabled !== 'boolean') problems.push('cache.disabled must be true or false');
  if (cache?.disabled === true && interval !== 0) problems.push('cache.disabled does not work with refreshIntervalMs or stream, which need results in memory');
  if (cache?.maxEntries !== undefined) range('cache.maxEntries', cache.maxEntries, 1, Number.MAX_SAFE_INTEGER);
  if (cache?.maxBytes !== undefined) range('cache.maxBytes', cache.maxBytes, 1, Number.MAX_SAFE_INTEGER);
  return problems.length === 0
    ? { ok: true, value: { ...options, refreshIntervalMs: interval } }
    : { ok: false, error: new FireweaveError('Configuration', { message: `[fireweave] ${problems.join('; ')}.` }) };
}
