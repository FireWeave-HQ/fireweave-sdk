/**
 * FireweaveWebRuntime — the async/sync boundary.
 *
 * `initialize()` and `setContext()` prefetch a decision cache asynchronously;
 * `evaluateSync()` is a pure read of that cache. That split is what lets a
 * synchronous OpenFeature web provider sit on top of an architecture that is
 * otherwise async, without either side bending.
 *
 * ## Fail-open, not fail-silent
 *
 * A hung backend must not block app boot, so the prefetch races a ceiling. What
 * happens when the ceiling wins is the design decision that matters: this
 * runtime enters `STALE` — not `READY` — and serves defaults with reason
 * `STALE`, so a timed-out boot is DISTINGUISHABLE from a successful one.
 *
 * The tempting alternative (resolve the race and carry on) makes a failed
 * prefetch look exactly like a successful one where every control point
 * happened to be off. Under a progressive rollout that is the difference
 * between "nobody got the feature because the ramp is at 0%" and "nobody got
 * the feature because the SDK never reached the server", and no operator can
 * tell those apart after the fact.
 *
 * ## Validation order (spec/control-points.md "Validation, before any I/O")
 *
 * `evaluateSync` validates in the fixed order the spec names — key,
 * default-vs-type, context, lifecycle — stopping at the first failure, and
 * only THEN consults the prefetched cache. "Before any I/O" reads literally
 * for node (the adapter call is the I/O); web has already done its I/O
 * earlier (the prefetch), so here the same four-step order gates the cache
 * READ instead, for the same reason: a malformed call must degrade to the
 * caller's default without depending on what happens to be in the cache.
 */
import { FireweaveError, isFireweaveError } from '../domain/errors.js';
import { DEFAULT_CONTEXT_LIMITS, DEFAULT_RESERVED_ATTRIBUTE_KEYS, mergeContexts } from '../domain/context.js';
import type { ContextInput, ContextLimits, ContextPolicy } from '../domain/context.js';
import {
  canonicalizeContext,
  matchesExpectedType,
  validateContext,
  validateControlPointKey,
  validateDefaultValue,
} from '../domain/validation.js';
import type { ExpectedFlagType } from '../domain/validation.js';
import type {
  AdapterResolution,
  PrefetchResult,
  RegisterTargetOptions,
  RegisterTargetResult,
  ResultStore,
  StoredResult,
  StoredResults,
  WebBackendAdapter,
} from './ports.js';
import type {
  CanonicalContext,
  Decision,
  DecisionReason,
  Exposure,
  JsonValue,
  LifecycleState,
  ReleaseContext,
  Signal,
} from '../domain/types.js';

export type { ExpectedFlagType } from '../domain/validation.js';

/** Ceiling on the initial prefetch so a hung backend cannot block boot. */
export const DEFAULT_FLAGS_READY_TIMEOUT_MS = 5_000;

/** How long a last known result is used after a failed load: 24 hours (spec/result-cache.md section 2). */
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ResultsConfig {
  /** After a failed load reads give the default (RC-35). Give no `store` with it. Default false. */
  readonly disabled?: boolean;
  /** How long a result is used after a failed load. Default 24 hours. */
  readonly maxAgeMs?: number;
  /** Another `maxAgeMs` for single control points, by key. */
  readonly maxAgeForMs?: ReadonlyMap<string, number>;
  /** Keeps the results for a page that starts without a network. Default: none. */
  readonly store?: ResultStore;
}

export interface RefreshOptions {
  /** Load only these control points; the results of the others stay as they are. */
  readonly controlPointKeys?: readonly string[];
  /** Tell the `onStateChange` listeners only when the state or a value is different. */
  readonly quiet?: boolean;
}

/** How a load ended. */
export interface LoadOutcome {
  readonly ok: boolean;
  /** False for a load of given control points only. */
  readonly all: boolean;
  /** The control points with a different value (spec/result-cache.md RC-27). */
  readonly changed: readonly string[];
}

export interface FireweaveWebRuntimeConfig {
  /** Context applied to every evaluation unless overridden per call. */
  readonly globalContext?: ContextInput;
  readonly limits?: Partial<ContextLimits>;
  /** Additional reserved attribute keys, beyond DEFAULT_RESERVED_ATTRIBUTE_KEYS. */
  readonly reservedAttributeKeys?: readonly string[];
  readonly flagsReadyTimeoutMs?: number;
  /** Restrict prefetch to a known set of control points. */
  readonly controlPointKeys?: readonly string[];
  /** @deprecated Does nothing: fw-server has no route for exposures any more. */
  readonly sendExposure?: boolean;
  readonly results?: ResultsConfig;
}

/** The control points for which `read` gives something else, before and after a load. */
function changedKeys(before: StoredResults, after: StoredResults, read: (result: StoredResult | undefined) => unknown): readonly string[] {
  const text = (result: StoredResult | undefined): string => JSON.stringify(read(result) ?? null);
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => text(before.get(key)) !== text(after.get(key)));
}

/** One answer of a load. */
interface Answer {
  readonly results: PrefetchResult;
  /** The control points that were asked; undefined means all. */
  readonly only: readonly string[] | undefined;
  readonly load: number;
}

/**
 * The results after an answer. It replaces the results of `only`, or all of
 * them, but never a result of a later load (RC-17). A control point that the
 * answer says nothing about keeps its last known result (RC-11): one that was
 * asked and is missing, one that is missing in an incomplete answer, and one
 * that the quota held back.
 */
function mergeAnswer(known: StoredResults | undefined, { results, only, load }: Answer): StoredResults {
  const at = Date.now();
  const merged = new Map<string, StoredResult>();
  for (const [key, result] of known ?? []) {
    if (result.load > load || (only !== undefined && !only.includes(key))) merged.set(key, result);
    else if (only !== undefined || results.incomplete === true) merged.set(key, { ...result, kept: true });
  }
  for (const [key, resolution] of results) {
    const before = merged.get(key);
    if (before !== undefined && (before.load > load || (resolution.found === false && resolution.quotaLimited === true))) continue;
    merged.set(key, { resolution, at, load });
  }
  return merged;
}

/** Filled objects by the object of the result, then by the JSON of the default. */
const filledObjects = new WeakMap<object, Map<string, JsonValue>>();
/** shortcut: a default with a time or a random number is new at each read, so more than this start again. */
const MAX_FILLED = 100;

/**
 * RC-29: an object value gets the first-level fields that only the default has.
 * The same result and default give the same object: a render compares it
 * (React's `useSyncExternalStore` never ends otherwise).
 */
function withDefaultFields(value: JsonValue, defaultValue: JsonValue): JsonValue {
  const isRecord = (v: JsonValue): v is { [key: string]: JsonValue } => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isRecord(value) || !isRecord(defaultValue)) return value;
  if (Object.keys(defaultValue).every((field) => Object.prototype.hasOwnProperty.call(value, field))) return value;
  const filled = { ...defaultValue, ...value };
  let id: string;
  try {
    id = JSON.stringify(defaultValue);
  } catch {
    return filled; // a default with a cycle
  }
  let known = filledObjects.get(value);
  if (known === undefined || known.size >= MAX_FILLED) filledObjects.set(value, (known = new Map()));
  const last = known.get(id);
  if (last !== undefined) return last;
  known.set(id, filled);
  return filled;
}

export class FireweaveWebRuntime {
  readonly adapter: WebBackendAdapter;
  readonly config: FireweaveWebRuntimeConfig;

  private state: LifecycleState = 'UNINITIALIZED';
  private results: StoredResults = new Map();
  /** The target that `results` belong to. */
  private resultsOf: string | undefined;
  /** The target changed, its load failed, and it has no last known results. */
  private hasNothing = false;
  /** Loads have numbers: which one is later does not depend on which one ends later. */
  private loads = 0;
  /** The first load for the current target. The answer of an earlier one counts for nothing (RC-28). */
  private firstLoad = 0;
  /** The latest load of all control points that gave an answer. */
  private answered = 0;
  /** Why the last load failed. Reads look at it only while the state is STALE. */
  private loadError = new FireweaveError('BackendUnavailable');
  private globalContext: ContextInput;
  private readonly contextPolicy: ContextPolicy;
  private releaseContext: ReleaseContext = {};
  private readonly listeners = new Set<(state: LifecycleState) => void>();
  private readonly loadListeners = new Set<(outcome: LoadOutcome) => void>();

  constructor(adapter: WebBackendAdapter, config: FireweaveWebRuntimeConfig = {}) {
    this.adapter = adapter;
    this.config = config;
    this.globalContext = { ...(config.globalContext ?? {}) };
    this.contextPolicy = {
      limits: { ...DEFAULT_CONTEXT_LIMITS, ...(config.limits ?? {}) },
      reservedAttributeKeys: [...DEFAULT_RESERVED_ATTRIBUTE_KEYS, ...(config.reservedAttributeKeys ?? [])],
      // Not required at the generic context-validation layer — web's
      // targetingKey requirement is enforced at the remote adapter's
      // prefetch/registerTarget boundary, not on every read.
      requireTargetingKey: false,
    };
  }

  getState(): LifecycleState {
    return this.state;
  }

  onStateChange(listener: (state: LifecycleState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called after each load, whatever started it. */
  onLoad(listener: (outcome: LoadOutcome) => void): () => void {
    this.loadListeners.add(listener);
    return () => this.loadListeners.delete(listener);
  }

  private setState(next: LifecycleState): void {
    this.state = next;
    for (const l of this.listeners) l(next);
  }

  setReleaseContext(ctx: ReleaseContext): void {
    this.releaseContext = { ...ctx };
  }

  getReleaseContext(): ReleaseContext {
    return this.releaseContext;
  }

  /** Initialize the adapter and populate the cache. Never throws. */
  async initialize(context?: ContextInput): Promise<void> {
    if (this.state === 'SHUTDOWN') return;
    this.setState('INITIALIZING');
    if (context !== undefined) this.globalContext = { ...this.globalContext, ...context };

    try {
      await this.adapter.initialize();
    } catch {
      this.setState('ERROR');
      return;
    }
    await this.refresh();
  }

  /**
   * Replace the global context and re-prefetch — the identity-change path.
   *
   * Call this after sign-in with the user's stable id, so percentage ramps
   * bucket on that id rather than on an anonymous one. Returns the keys whose
   * decisions changed, so a provider can emit a targeted ConfigurationChanged.
   *
   * Until the load ends, reads give the results of the previous target. When it
   * fails they do not: results belong to one target (RC-25).
   */
  async setContext(context: ContextInput): Promise<readonly string[]> {
    // `read` deletes the record of another target, now and not after the load.
    if (context.targetingKey !== this.globalContext.targetingKey) this.config.results?.store?.read(context.targetingKey ?? '');
    this.globalContext = { ...context };
    this.firstLoad = this.loads + 1;
    const before = this.results;
    await this.refresh();
    return changedKeys(before, this.results, (result) => result?.resolution);
  }

  /** Re-run the prefetch against the current global context. */
  async refresh(options: RefreshOptions = {}): Promise<void> {
    if (this.state === 'SHUTDOWN') return;

    const load = (this.loads += 1);
    let only: readonly string[] | undefined;
    const settle = (next: LifecycleState, results: StoredResults): void => {
      const changed = changedKeys(this.results, results, (result) => result?.resolution.value);
      this.results = results;
      if (options.quiet !== true || next !== this.state || changed.length > 0) this.setState(next);
      for (const listener of this.loadListeners) listener({ ok: next === 'READY', all: only === undefined, changed });
    };

    let canonical: CanonicalContext;
    try {
      canonical = canonicalizeContext(mergeContexts(this.globalContext), this.contextPolicy);
    } catch {
      settle('ERROR', this.results);
      return;
    }
    const target = canonical.targetingKey ?? '';
    const lastKnown = (): StoredResults | undefined =>
      this.resultsOf === target ? this.results : this.config.results?.store?.read(target);
    const failed = (error: FireweaveError): void => {
      if (load < this.answered) return settle(this.state, this.results);
      this.loadError = error;
      const known = this.config.results?.disabled === true ? undefined : lastKnown();
      this.hasNothing ||= known === undefined && this.resultsOf !== undefined;
      if (known !== undefined) this.resultsOf = target;
      settle('STALE', known ?? new Map());
    };

    const timeoutMs = this.config.flagsReadyTimeoutMs ?? DEFAULT_FLAGS_READY_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const TIMED_OUT = Symbol('timeout');

    // After a failed load all results are old, so a load of some of them asks for all.
    only = this.state === 'READY' && this.resultsOf === target ? options.controlPointKeys : undefined;
    const controlPointKeys = only ?? this.config.controlPointKeys;
    const prefetch = this.adapter.prefetch(canonical, controlPointKeys !== undefined ? { controlPointKeys } : undefined);

    try {
      const result = await Promise.race([
        prefetch,
        new Promise<typeof TIMED_OUT>((resolve) => {
          timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
        }),
      ]);
      if (this.isOutdated(load)) return;

      if (result === TIMED_OUT) {
        // Fail OPEN (boot continues) but not SILENT: reads will carry STALE and
        // the lifecycle says so. Swallow the late rejection so a slow failure
        // does not surface as an unhandled rejection minutes later.
        void prefetch.catch(() => undefined);
        failed(new FireweaveError('Timeout'));
        return;
      }

      const isLate = this.config.results?.disabled === true && only !== undefined && this.state !== 'READY'; // RC-35: a later load failed
      if (load < this.answered || isLate) return settle(this.state, this.results);
      const known = this.resultsOf === target || result.incomplete === true ? lastKnown() : undefined;
      let results = mergeAnswer(known, { results: result, only, load });
      if (this.config.results?.disabled === true) results = new Map([...results].filter(([, { kept }]) => kept !== true));
      this.resultsOf = target;
      this.hasNothing = false;
      if (only === undefined) this.answered = load;
      // Results of some control points do not make the others new after a later load that failed.
      settle(only === undefined ? 'READY' : this.state, results);
      this.config.results?.store?.write(target, results);
    } catch (err) {
      if (this.isOutdated(load)) return;
      failed(isFireweaveError(err) ? err : new FireweaveError('BackendUnavailable'));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** RC-28: the target changed, or the page shut down, while a load ran: its answer counts for nothing. */
  private isOutdated(load: number): boolean {
    return this.getState() === 'SHUTDOWN' || load < this.firstLoad;
  }

  /**
   * Synchronous evaluation against the prefetched cache. Never throws —
   * failures surface as ERROR decisions, exactly like the OpenFeature
   * contract.
   *
   * Validates in the fixed order spec/control-points.md "Validation, before
   * any I/O" names — key, default-vs-type, context, lifecycle — stopping at
   * the first failure. Only once all four pass does this consult the cache.
   */
  evaluateSync(
    controlPointKey: string,
    expectedType: ExpectedFlagType,
    defaultValue: JsonValue,
    invocationContext?: ContextInput
  ): Decision {
    const keyResult = validateControlPointKey(controlPointKey);
    if (!keyResult.ok) {
      return this.errorDecision(controlPointKey, defaultValue, keyResult.error);
    }

    const defaultResult = validateDefaultValue(expectedType, defaultValue);
    if (!defaultResult.ok) {
      return this.errorDecision(controlPointKey, defaultValue, defaultResult.error);
    }

    // The validated context here is not what SELECTS the cached decision —
    // that was fixed by the last prefetch (ADR-0009: evaluation is a pure
    // cache read). It still has to be validated: a caller must not be able to
    // bypass context limits/reserved-key checks just by moving an oversized or
    // malformed structure into the per-call argument instead of the
    // constructor's globalContext.
    const merged = mergeContexts(this.globalContext, invocationContext);
    const contextResult = validateContext(merged, this.contextPolicy);
    if (!contextResult.ok) {
      return this.errorDecision(controlPointKey, defaultValue, contextResult.error);
    }

    const lifecycleError = this.lifecycleError();
    if (lifecycleError !== undefined) {
      return this.errorDecision(controlPointKey, defaultValue, lifecycleError);
    }

    const result = this.results.get(controlPointKey);
    if (result === undefined || result.resolution.found === false) {
      // spec/modes.md "Behaviour per mode": local's unknown-key row is
      // `default`/reason `DEFAULT` — deliberately not an error. The local
      // adapter signals this via `missReason: 'DEFAULT'` (adapter.ts); every
      // other adapter leaves it undefined and keeps the path below.
      if (this.adapter.missReason === 'DEFAULT') {
        return { controlPointKey, value: defaultValue, reason: 'DEFAULT', metadata: {} };
      }
      // A cache miss while STALE is not a missing control point — it is an
      // unanswered question. Reporting FLAG_NOT_FOUND there would send a
      // caller hunting for a flag that may well exist.
      if (this.state === 'STALE' && this.hasNothing) return this.errorDecision(controlPointKey, defaultValue, this.loadError);
      if (this.state === 'STALE') {
        return {
          controlPointKey,
          value: defaultValue,
          reason: 'STALE',
          variant: 'default',
          metadata: { 'fireweave.stale': true },
        };
      }
      return this.errorDecision(controlPointKey, defaultValue, new FireweaveError('ControlPointNotFound'));
    }

    const { resolution, at, kept } = result;
    const failure = this.state === 'STALE' ? this.loadError : kept === true ? new FireweaveError('ControlPointNotFound') : undefined;
    const { maxAgeMs = DEFAULT_MAX_AGE_MS, maxAgeForMs } = this.config.results ?? {};
    const age = Date.now() - at;
    // A clock that went back makes the age negative: that result counts as too old.
    if (failure !== undefined && !(age >= 0 && age < (maxAgeForMs?.get(controlPointKey) ?? maxAgeMs))) {
      return {
        ...this.errorDecision(controlPointKey, defaultValue, failure),
        errorMessage: `${failure.message}; the last known result is too old`,
      };
    }

    const stored = resolution.value ?? null;
    if (!matchesExpectedType(stored, expectedType)) {
      return this.errorDecision(controlPointKey, defaultValue, new FireweaveError('TypeMismatch'));
    }
    const value = withDefaultFields(stored, defaultValue);

    const metadata = this.metadataFor(resolution);
    return {
      controlPointKey,
      value,
      reason: failure !== undefined ? 'STALE' : this.reasonFor(resolution),
      ...(resolution.variant !== undefined ? { variant: resolution.variant } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };
  }

  private reasonFor(resolution: AdapterResolution): DecisionReason {
    if (resolution.enabled === false) return 'DISABLED';
    if (resolution.reason !== undefined) return resolution.reason;
    return 'TARGETING_MATCH';
  }

  private metadataFor(resolution: AdapterResolution): Record<string, string | number | boolean> | undefined {
    const metadata: Record<string, string | number | boolean> = {};
    if (resolution.version !== undefined) metadata['fireweave.controlPointVersion'] = resolution.version;
    if (resolution.reasonCode !== undefined) metadata['fireweave.reasonCode'] = resolution.reasonCode;
    if (resolution.quotaLimited === true) metadata['fireweave.quotaLimited'] = true;
    return Object.keys(metadata).length > 0 ? metadata : undefined;
  }

  /** @deprecated Does nothing: fw-server has no route for exposures any more. */
  recordExposure(_exposure: Exposure): void {}

  /** @deprecated Does nothing: fw-server has no route for signals any more. */
  recordSignal(_signal: Signal): void {}

  async registerTarget(
    targetingKey: string,
    options: RegisterTargetOptions = {}
  ): Promise<RegisterTargetResult> {
    if (this.state === 'SHUTDOWN') {
      return { ok: false, error: new FireweaveError('AlreadyClosed') };
    }
    if (this.adapter.registerTarget === undefined) {
      return { ok: false, error: new FireweaveError('UnsupportedCapability') };
    }
    try {
      return await this.adapter.registerTarget(targetingKey, options);
    } catch (err) {
      return {
        ok: false,
        error: isFireweaveError(err) ? err : new FireweaveError('BackendUnavailable'),
      };
    }
  }

  async flush(options: { beacon?: boolean } = {}): Promise<void> {
    await this.adapter.flush?.(options);
  }

  async shutdown(): Promise<void> {
    if (this.state === 'SHUTDOWN') return;
    try {
      await this.adapter.flush?.();
    } catch {
      // best-effort flush; never throw from shutdown
    }
    try {
      await this.adapter.shutdown();
    } catch {
      // never throw from shutdown
    }
    this.results = new Map();
    this.setState('SHUTDOWN');
  }

  private lifecycleError(): FireweaveError | undefined {
    switch (this.state) {
      case 'UNINITIALIZED':
      case 'INITIALIZING':
        return new FireweaveError('NotReady');
      case 'ERROR':
        return new FireweaveError('BackendUnavailable');
      case 'SHUTDOWN':
        return new FireweaveError('AlreadyClosed');
      default:
        // READY, STALE: no lifecycle error — a STALE miss is handled
        // specially in the cache-lookup branch above.
        return undefined;
    }
  }

  private errorDecision(controlPointKey: string, defaultValue: JsonValue, err: FireweaveError): Decision {
    return {
      controlPointKey,
      value: defaultValue,
      reason: 'ERROR',
      errorCode: err.openFeatureErrorCode,
      errorKind: err.kind,
      errorMessage: err.message,
      metadata: { 'fireweave.errorKind': err.kind, ...err.metadata },
    };
  }
}
