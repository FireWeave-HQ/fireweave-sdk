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

/** The call was not made, or its failure says nothing about fw-server. Every other error is a failed call (RC-11). */
const NOT_A_FAILED_CALL: ReadonlySet<FireweaveErrorKind> = new Set([
  'InvalidContext',
  'NotReady',
  'AlreadyClosed',
  'Configuration',
  'UnsupportedCapability',
]);

interface Entry {
  /** The result as JSON, so a caller that changes its object cannot change the cache. */
  readonly json: string;
  /** When the answer arrived. */
  readonly at: number;
  /** The number of the call that brought it. */
  readonly call: number;
}

/** Reads give last known results without a call until `at` is 30 seconds ago (RC-15). */
interface Wait {
  readonly at: number;
  /** A later stream message ends it. */
  readonly since: number;
  readonly error: FireweaveError;
}

/** A target that has results. */
interface Target {
  /** Its control points in the cache. */
  readonly keys: Set<string>;
  /** Its last call failed, and no other target was waiting then. */
  failing: boolean;
  wait?: Wait;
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
  private readonly targets = new Map<string, Target>();
  private readonly openCalls = new Map<string, OpenCall>();
  private bytes = 0;
  /** Numbers calls, stream messages and deletions in one order. */
  private counter = 0;
  /** The last message for one key, for all keys, and for anything. */
  private readonly changed = new Map<string, number>();
  private changedAll = 0;
  private changedAny = 0;
  private cleared = 0;
  /** The wait of all targets. */
  private wait: Wait | undefined;

  constructor(adapter: BackendAdapter, options: ResultOptions = {}) {
    this.adapter = adapter;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 0;
    this.maxAgeForMs = new Map(Object.entries(options.cache?.maxAgeForMs ?? {}));
    this.maxAgeMs = options.cache?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.maxEntries = options.cache?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options.cache?.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  async resolve(controlPointKey: string, context: CanonicalContext, options: ResolveOptions = {}): Promise<AdapterResolution> {
    const target = targetId(context);
    const id = target + controlPointKey;
    const changed = Math.max(this.changedAll, this.changed.get(controlPointKey) ?? 0);
    const entry = this.entries.get(id);
    if (entry !== undefined) {
      if (this.isNew(entry, changed)) return JSON.parse(entry.json) as AdapterResolution;
      const waiting = this.waiting(target);
      if (waiting !== undefined) return this.lastKnown(target, controlPointKey, waiting);
    }
    try {
      const json = await this.ask(id, changed, options.signal, async (call) => {
        const answer = await this.adapter.resolve(controlPointKey, context, options);
        if (saysNothing(answer)) throw noResult(answer.quotaLimited);
        const result = JSON.stringify(answer);
        this.succeeded(target);
        this.keep(target, controlPointKey, result, call);
        return result;
      });
      return JSON.parse(json) as AdapterResolution;
    } catch (error) {
      return this.lastKnown(target, controlPointKey, this.failed(target, error, options.signal));
    }
  }

  /** All control points of one target. The list of their keys is one more entry, with the empty key. */
  async resolveAll(context: CanonicalContext): Promise<TargetResults> {
    const target = targetId(context);
    const list = this.entries.get(target);
    if (list !== undefined) {
      const kept = this.isNew(list, this.changedAny) ? this.listed(target, list) : undefined;
      if (kept !== undefined) return kept;
      const waiting = this.waiting(target);
      if (waiting !== undefined) return this.allLastKnown(target, waiting);
    }
    let answered: Array<[string, AdapterResolution]>;
    let quotaLimited: boolean;
    try {
      const json = await this.ask(target, this.changedAny, undefined, async (call) => {
        const { results, miss } = await this.adapter.resolveAll!(context);
        const limited = !(miss instanceof FireweaveError) && miss.quotaLimited === true;
        const said = [...results].filter(([, result]) => !(result instanceof FireweaveError) && !saysNothing(result));
        if (!limited) {
          this.succeeded(target);
          for (const key of this.keysOf(target)) {
            if (!results.has(key) && this.entries.get(target + key)!.call < call) this.drop(target, key);
          }
          this.keep(target, '', JSON.stringify(said.map(([key]) => key)), call);
        }
        for (const [key, result] of said) this.keep(target, key, JSON.stringify(result), call);
        return JSON.stringify([said, limited]);
      });
      [answered, quotaLimited] = JSON.parse(json) as [Array<[string, AdapterResolution]>, boolean];
    } catch (error) {
      return this.allLastKnown(target, this.failed(target, error));
    }
    if (!quotaLimited) return { results: new Map(answered), miss: { found: false } };
    const known = this.allLastKnown(target, this.failed(target, noResult(true)));
    return { results: new Map([...known.results, ...answered]), miss: known.miss };
  }

  /** A stream message: these results, or all, are not new any more. */
  invalidate(keys?: readonly string[]): void {
    this.changedAny = ++this.counter; // fw-server is there again: this also ends each wait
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
    this.targets.clear();
    this.wait = undefined;
    this.bytes = 0;
    this.cleared = ++this.counter;
  }

  private isNew(entry: Entry, changed: number): boolean {
    return entry.call > changed && age(entry.at) < this.refreshIntervalMs;
  }

  /** RC-15: the error behind the wait of all targets, or of this one. Without a refresh interval no read waits. */
  private waiting(target: string): FireweaveError | undefined {
    if (this.isActive(this.wait)) return this.wait.error;
    const own = this.targets.get(target)?.wait;
    return this.isActive(own) ? own.error : undefined;
  }

  private isActive(wait: Wait | undefined): wait is Wait {
    return wait !== undefined && wait.since > this.changedAny && age(wait.at) < Math.min(this.refreshIntervalMs, SHORTEST_REFRESH_MS);
  }

  /** The target is good again, and fw-server answers. A target that keeps failing goes on waiting alone. */
  private succeeded(target: string): void {
    this.wait = undefined;
    const known = this.targets.get(target);
    if (known === undefined) return;
    known.failing = false;
    delete known.wait;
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

  private keep(target: string, key: string, json: string, call: number): void {
    const id = target + key;
    const previous = this.entries.get(id);
    if (call < this.cleared || (previous !== undefined && previous.call > call)) return;
    const size = id.length + json.length;
    if (previous !== undefined) {
      this.entries.delete(id);
      this.bytes -= id.length + previous.json.length;
    }
    if (size > this.maxBytes) return this.forget(target, key);
    this.entries.set(id, { json, at: performance.now(), call });
    this.bytes += size;
    const known = this.targets.get(target);
    if (known !== undefined) known.keys.add(key);
    else this.targets.set(target, { keys: new Set([key]), failing: false });
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      const end = oldest.indexOf('\n') + 1;
      this.drop(oldest.slice(0, end), oldest.slice(end));
    }
  }

  private drop(target: string, key: string): void {
    const id = target + key;
    const entry = this.entries.get(id);
    if (entry === undefined) return;
    this.entries.delete(id);
    this.bytes -= id.length + entry.json.length;
    this.forget(target, key);
  }

  private forget(target: string, key: string): void {
    const known = this.targets.get(target);
    if (known?.keys.delete(key) && known.keys.size === 0) this.targets.delete(target);
  }

  /** The control points of a target in the cache, without its list. */
  private keysOf(target: string): string[] {
    return [...(this.targets.get(target)?.keys ?? [])].filter((key) => key !== '');
  }

  /**
   * The error of a failed call, noted for the wait. Any other error is thrown.
   *
   * The first failure of a target with a result holds back all targets, because
   * it can be an outage. When the same target fails again after that, it is the
   * target: only it waits, also while other targets succeed.
   */
  private failed(target: string, reason: unknown, signal?: AbortSignal): FireweaveError {
    const error = isFireweaveError(reason) ? reason : new FireweaveError('Internal', { cause: reason });
    if (error.kind === 'Authentication') {
      this.clear();
      throw error;
    }
    if (NOT_A_FAILED_CALL.has(error.kind) || (error.cause as { status?: number } | undefined)?.status === 400) throw error;
    const known = this.targets.get(target);
    if (known === undefined || signal?.aborted === true || this.isActive(this.wait)) return error;
    const wait = { at: performance.now(), since: ++this.counter, error };
    if (!known.failing) this.wait = wait;
    else if (!this.isActive(known.wait)) known.wait = wait;
    known.failing = true;
    return error;
  }

  private lastKnown(target: string, controlPointKey: string, error: FireweaveError): AdapterResolution {
    const entry = this.entries.get(target + controlPointKey);
    const result = entry && (JSON.parse(entry.json) as AdapterResolution);
    if (entry === undefined || !result?.found) throw error;
    if (age(entry.at) >= (this.maxAgeForMs.get(controlPointKey) ?? this.maxAgeMs)) {
      this.drop(target, controlPointKey);
      throw new FireweaveError(error.kind, { message: `${error.message}; the last known result is too old`, metadata: error.metadata, cause: error });
    }
    return { ...result, reason: 'STALE', fromCache: true };
  }

  private allLastKnown(target: string, error: FireweaveError): TargetResults {
    const results = new Map<string, AdapterResolution | FireweaveError>();
    for (const key of this.keysOf(target)) {
      try {
        results.set(key, this.lastKnown(target, key, error));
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
}

/** RC-11: the answer has no word about the control point, or the quota was reached before it was evaluated. */
const saysNothing = (answer: AdapterResolution): boolean => !answer.found && (answer.missing === true || answer.quotaLimited === true);

/** What a read of such an answer gives without a last known result, as in 3.1. */
const noResult = (quotaLimited: boolean | undefined): FireweaveError =>
  new FireweaveError('ControlPointNotFound', { metadata: quotaLimited === true ? { 'fireweave.quotaLimited': true } : {} });

/** The target with its attributes and groups. JSON has no raw line break, so the key after it cannot be confused with it. */
function targetId(context: CanonicalContext): string {
  return `${stableStringify(context as unknown as JsonValue)}\n`;
}
