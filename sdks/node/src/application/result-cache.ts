/**
 * Keeps the results of fw-server in memory (spec/result-cache.md). It stands
 * between the runtime and a backend adapter and answers the same two questions.
 *
 * With `refreshIntervalMs` 0, the default, each read is still one call, and the
 * cache only gives the last known result when a call fails.
 */
import { FireweaveError, isFireweaveError, type FireweaveErrorKind } from '../domain/errors.js';
import {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_ENTRIES,
  SHORTEST_REFRESH_MS,
  type ResultOptions,
} from '../domain/result-options.js';
import type { CanonicalContext, JsonValue } from '../domain/types.js';
import type { AdapterResolution, BackendAdapter, ResolveOptions, TargetResults } from './ports.js';
import { stableStringify } from './runtime.js';

/** RC-11: the call gave no results. A 401 and a 400 are handled apart. */
const FAILED_CALL: ReadonlySet<FireweaveErrorKind> = new Set([
  'Authorization',
  'RateLimited',
  'Timeout',
  'Network',
  'BackendUnavailable',
  'MalformedResponse',
]);

interface Entry {
  /** The result as JSON, so a caller that changes its object cannot change the cache. */
  readonly json: string;
  /** When the answer arrived. */
  readonly at: number;
  /** The number of the call that brought it. */
  readonly call: number;
}

interface OpenCall {
  readonly call: number;
  readonly answer: Promise<string>;
}

const age = (at: number): number => performance.now() - at;

export class ResultCache {
  private readonly adapter: BackendAdapter;
  private readonly refreshIntervalMs: number;
  private readonly maxAgeForMs: ReadonlyMap<string, number>;
  private readonly maxAgeMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  /** The result that was not refreshed for the longest time is first. */
  private readonly entries = new Map<string, Entry>();
  private readonly openCalls = new Map<string, OpenCall>();
  private bytes = 0;
  /** Numbers calls, stream messages and deletions in one order. */
  private counter = 0;
  /** The last message for one key, for all keys, and for anything. */
  private readonly changed = new Map<string, number>();
  private changedAll = 0;
  private changedAny = 0;
  private cleared = 0;
  private failure: { readonly at: number; readonly error: FireweaveError } | undefined;

  constructor(adapter: BackendAdapter, options: ResultOptions = {}) {
    this.adapter = adapter;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 0;
    this.maxAgeForMs = new Map(Object.entries(options.cache?.maxAgeForMs ?? {}));
    this.maxAgeMs = options.cache?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.maxEntries = options.cache?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options.cache?.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  async resolve(controlPointKey: string, context: CanonicalContext, options: ResolveOptions = {}): Promise<AdapterResolution> {
    const id = `${targetId(context)}${controlPointKey}`;
    const changed = Math.max(this.changedAll, this.changed.get(controlPointKey) ?? 0);
    const entry = this.entries.get(id);
    if (entry !== undefined) {
      if (this.isNew(entry, changed)) return JSON.parse(entry.json) as AdapterResolution;
      const waiting = this.waiting();
      if (waiting !== undefined) return this.lastKnown(id, controlPointKey, waiting);
    }
    try {
      const json = await this.ask(id, changed, options.signal, async (call) => {
        const result = JSON.stringify(await this.adapter.resolve(controlPointKey, context, options));
        this.keep(id, result, call);
        return result;
      });
      return JSON.parse(json) as AdapterResolution;
    } catch (error) {
      return this.lastKnown(id, controlPointKey, this.failed(error, options.signal));
    }
  }

  /** All control points of one target. The list of their keys is one more entry, with the empty key. */
  async resolveAll(context: CanonicalContext): Promise<TargetResults> {
    const target = targetId(context);
    const list = this.entries.get(target);
    if (list !== undefined) {
      const kept = this.isNew(list, this.changedAny) ? this.listed(target, list) : undefined;
      if (kept !== undefined) return kept;
      const waiting = this.waiting();
      if (waiting !== undefined) return this.allLastKnown(target, waiting);
    }
    try {
      const json = await this.ask(target, this.changedAny, undefined, async (call) => {
        const { results } = await this.adapter.resolveAll!(context);
        for (const [id, entry] of this.ofTarget(target)) {
          if (!results.has(id.slice(target.length)) && entry.call < call) this.drop(id);
        }
        this.keep(target, JSON.stringify([...results.keys()]), call);
        for (const [key, result] of results) this.keep(target + key, JSON.stringify(result), call);
        return JSON.stringify([...results]);
      });
      return { results: new Map(JSON.parse(json) as Array<[string, AdapterResolution]>), miss: { found: false } };
    } catch (error) {
      return this.allLastKnown(target, this.failed(error));
    }
  }

  /** A stream message: these results, or all, are not new any more. */
  invalidate(keys?: readonly string[]): void {
    this.changedAny = ++this.counter;
    this.failure = undefined; // fw-server is there again
    if (keys === undefined) {
      this.changedAll = this.changedAny;
      this.changed.clear();
    } else {
      for (const key of keys) this.changed.set(key, this.changedAny);
    }
  }

  /** RC-12: after a 401 no result may stay, also not one that is still on its way. */
  clear(): void {
    this.entries.clear();
    this.bytes = 0;
    this.cleared = ++this.counter;
  }

  private isNew(entry: Entry, changed: number): boolean {
    return entry.call > changed && age(entry.at) < this.refreshIntervalMs;
  }

  /** RC-15: the error of a call that failed less than 30 seconds ago. Without a refresh interval no read waits. */
  private waiting(): FireweaveError | undefined {
    const waitMs = Math.min(this.refreshIntervalMs, SHORTEST_REFRESH_MS);
    return this.failure !== undefined && age(this.failure.at) < waitMs ? this.failure.error : undefined;
  }

  /** RC-16: with a refresh interval, the same question at the same time is one call. */
  private ask(
    id: string,
    changed: number,
    signal: AbortSignal | undefined,
    send: (call: number) => Promise<string>,
  ): Promise<string> {
    const share = this.refreshIntervalMs > 0 && signal === undefined;
    const open = this.openCalls.get(id);
    if (share && open !== undefined && open.call > changed) return open.answer;
    const call = ++this.counter;
    const answer = send(call);
    if (share) {
      this.openCalls.set(id, { call, answer });
      const done = (): void => {
        if (this.openCalls.get(id)?.call === call) this.openCalls.delete(id);
      };
      answer.then(done, done);
    }
    return answer;
  }

  private keep(id: string, json: string, call: number): void {
    this.failure = undefined;
    const previous = this.entries.get(id);
    if (call < this.cleared || (previous !== undefined && previous.call > call)) return;
    this.drop(id);
    if (id.length + json.length > this.maxBytes) return;
    this.entries.set(id, { json, at: performance.now(), call });
    this.bytes += id.length + json.length;
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.drop(oldest);
    }
  }

  private drop(id: string): void {
    const entry = this.entries.get(id);
    if (entry === undefined) return;
    this.entries.delete(id);
    this.bytes -= id.length + entry.json.length;
  }

  /** The error of a failed call, noted for the wait. Anything else is thrown: it says nothing about the last known result. */
  private failed(error: unknown, signal?: AbortSignal): FireweaveError {
    if (!isFireweaveError(error)) throw error;
    if (error.kind === 'Authentication') this.clear();
    if (!FAILED_CALL.has(error.kind) || (error.cause as { status?: number } | undefined)?.status === 400) throw error;
    if (signal?.aborted !== true) this.failure = { at: performance.now(), error };
    return error;
  }

  private lastKnown(id: string, controlPointKey: string, error: FireweaveError): AdapterResolution {
    const entry = this.entries.get(id);
    const result = entry && (JSON.parse(entry.json) as AdapterResolution);
    if (entry === undefined || !result?.found) throw error;
    if (age(entry.at) >= (this.maxAgeForMs.get(controlPointKey) ?? this.maxAgeMs)) {
      this.drop(id);
      throw new FireweaveError(error.kind, { message: `${error.message}; the last known result is too old`, cause: error });
    }
    return { ...result, reason: 'STALE', fromCache: true };
  }

  private allLastKnown(target: string, error: FireweaveError): TargetResults {
    const results = new Map<string, AdapterResolution | FireweaveError>();
    for (const [id] of this.ofTarget(target)) {
      const key = id.slice(target.length);
      try {
        results.set(key, this.lastKnown(id, key, error));
      } catch (reason) {
        results.set(key, reason as FireweaveError);
      }
    }
    return { results, miss: error };
  }

  /** The results that `list` names; undefined when one of them was evicted. */
  private listed(target: string, list: Entry): TargetResults | undefined {
    const results = new Map<string, AdapterResolution>();
    for (const key of JSON.parse(list.json) as string[]) {
      const entry = this.entries.get(target + key);
      if (entry === undefined) return undefined;
      results.set(key, JSON.parse(entry.json) as AdapterResolution);
    }
    return { results, miss: { found: false } };
  }

  /** shortcut: reads all entries, once for each forTarget call; index them by target if maxEntries goes far above 100,000. */
  private ofTarget(target: string): Array<[string, Entry]> {
    return [...this.entries].filter(([id]) => id.length > target.length && id.startsWith(target));
  }
}

/** The target with its attributes and groups. JSON has no raw line break, so the key after it cannot be confused with it. */
function targetId(context: CanonicalContext): string {
  return `${stableStringify(context as unknown as JsonValue)}\n`;
}
