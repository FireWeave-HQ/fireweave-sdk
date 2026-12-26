/**
 * FireweaveRuntime: shared engine behind the OpenFeature provider and the
 * FireweaveClient extensions. Owns lifecycle state machine, config validation,
 * context policy, and decision construction. Defaults never throw: evaluation
 * always returns a Decision.
 */
import { FireweaveError, isFireweaveError } from '../domain/errors.js';
import { assertHostAllowed } from '../infrastructure/hosts.js';
import {
  DEFAULT_CONTEXT_LIMITS,
  DEFAULT_RESERVED_ATTRIBUTE_KEYS,
  mergeContexts,
  type ContextInput,
  type ContextLimits,
  type ContextPolicy,
} from '../domain/context.js';
import {
  matchesExpectedType,
  validateContext,
  validateControlPointKey,
  validateDefaultValue,
  type ExpectedFlagType,
} from '../domain/validation.js';
import type {
  AdapterResolution,
  BackendAdapter,
  RegisterTargetOptions,
  RegisterTargetResult,
  TargetResults,
} from './ports.js';
import type {
  CanonicalContext,
  Decision,
  DecisionReason,
  JsonValue,
  LifecycleState,
} from '../domain/types.js';

export type { ExpectedFlagType } from '../domain/validation.js';

export interface FireweaveRuntimeConfig {
  /**
   * Fireweave project/runtime key (`project-api-key_…`). Adapters may also read
   * it from their own options.
   */
  projectApiKey?: string;
  /** Backend host (must be http(s) and pass the allowlist). */
  host?: string;
  /**
   * SSRF allowlist: hostnames the SDK may talk to. Empty/undefined ⇒ the
   * canonical Fireweave default allowlist + loopback (DEFAULT_ALLOWED_HOSTS).
   * Custom/self-hosted endpoints must be listed explicitly; ['*'] opts out.
   */
  allowedHosts?: readonly string[];
  /** Require targetingKey on every evaluation. */
  requireTargetingKey?: boolean;
  /** Context bound overrides (defaults are the ratified spec bounds). */
  limits?: Partial<ContextLimits>;
  /** Additional reserved attribute keys. */
  reservedAttributeKeys?: readonly string[];
  /** Shutdown flush deadline (ms). Default DEFAULT_SHUTDOWN_TIMEOUT_MS. */
  shutdownTimeoutMs?: number;
  /** Where reads get their results. Default: the adapter. `initFireweave` puts its result cache here. */
  results?: Pick<BackendAdapter, 'resolve' | 'resolveAll'>;
}

/** Default bound on shutdown/flush (matches capabilities.get()). */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000;

export interface EvaluateOptions {
  /** Attach flag payload as fireweave.payload metadata (sorted-key JSON string). */
  includePayload?: boolean;
  /** @deprecated Does nothing: fw-server has no route for exposures any more. */
  sendExposure?: boolean;
  signal?: AbortSignal;
}

function validateConfig(config: FireweaveRuntimeConfig): void {
  if (config.host !== undefined) {
    // Allowlist is ON by default: undefined/empty
    // allowedHosts falls back to the canonical Fireweave + loopback list.
    assertHostAllowed(config.host, config.allowedHosts);
  }
  if (config.limits !== undefined) {
    for (const value of Object.values(config.limits)) {
      if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
        throw new FireweaveError('Configuration');
      }
    }
  }
}

/** JSON stringify with deterministic (sorted) key order at every level. */
export function stableStringify(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k] as JsonValue)}`).join(',')}}`;
}

/** Steps 1 and 2 of the validation: the key, then the default against the type. */
function invalidRead(controlPointKey: string, expectedType: ExpectedFlagType, defaultValue: JsonValue): FireweaveError | undefined {
  const keyResult = validateControlPointKey(controlPointKey);
  if (!keyResult.ok) return keyResult.error;
  const defaultResult = validateDefaultValue(expectedType, defaultValue);
  return defaultResult.ok ? undefined : defaultResult.error;
}

/** RC-29: an object value gets the first-level fields that only the default has. */
function withDefaultFields(value: JsonValue, expectedType: ExpectedFlagType, defaultValue: JsonValue): JsonValue {
  const isRecord = (v: JsonValue): v is { [key: string]: JsonValue } => v !== null && typeof v === 'object' && !Array.isArray(v);
  return expectedType === 'object' && isRecord(value) && isRecord(defaultValue) ? { ...defaultValue, ...value } : value;
}

/**
 * H-2: non-Fireweave (vendor/internal) exception text never reaches the
 * outward errorMessage — the fixed taxonomy message is used and the original
 * error is preserved on `cause` only.
 */
const asFireweaveError = (err: unknown): FireweaveError =>
  isFireweaveError(err) ? err : new FireweaveError('Internal', { cause: err });

/** Reads one control point of a target that is already there. Never throws. */
export type TargetReader = (
  controlPointKey: string,
  expectedType: ExpectedFlagType,
  defaultValue: JsonValue,
  options?: EvaluateOptions,
) => Decision;

export class FireweaveRuntime {
  readonly adapter: BackendAdapter;
  readonly config: FireweaveRuntimeConfig;
  private readonly contextPolicy: ContextPolicy;
  private state: LifecycleState = 'UNINITIALIZED';
  private globalContext: ContextInput | undefined;
  private clientContext: ContextInput | undefined;
  private initPromise: Promise<void> | undefined;
  private readonly stateListeners = new Set<(state: LifecycleState) => void>();

  constructor(adapter: BackendAdapter, config: FireweaveRuntimeConfig = {}) {
    this.adapter = adapter;
    this.config = { ...config };
    const limits: ContextLimits = { ...DEFAULT_CONTEXT_LIMITS, ...(config.limits ?? {}) };
    this.contextPolicy = {
      limits,
      reservedAttributeKeys: [
        ...DEFAULT_RESERVED_ATTRIBUTE_KEYS,
        ...(config.reservedAttributeKeys ?? []),
      ],
      requireTargetingKey: config.requireTargetingKey ?? false,
    };
  }

  /** @deprecated Does nothing: the SDK records no exposures. */
  clearEvaluateExposureDedup(): void {}

  getState(): LifecycleState {
    return this.state;
  }

  onStateChange(listener: (state: LifecycleState) => void): void {
    this.stateListeners.add(listener);
  }

  private setState(next: LifecycleState): void {
    this.state = next;
    for (const listener of this.stateListeners) listener(next);
  }

  /** Mark definitions/cache staleness (adapter-driven). */
  markStale(): void {
    if (this.state === 'READY') this.setState('STALE');
  }

  setGlobalContext(context: ContextInput | undefined): void {
    this.globalContext = context;
  }

  setClientContext(context: ContextInput | undefined): void {
    this.clientContext = context;
  }

  /**
   * Initialize the runtime: validate config, then bring the adapter up.
   * Rejects with FireweaveError; Configuration errors put the runtime in FATAL.
   */
  async initialize(signal?: AbortSignal): Promise<void> {
    if (this.state === 'SHUTDOWN') {
      throw new FireweaveError('AlreadyClosed');
    }
    if (this.state === 'READY') return;
    if (this.initPromise !== undefined) return this.initPromise;

    this.initPromise = (async () => {
      this.setState('INITIALIZING');
      try {
        validateConfig(this.config);
      } catch (err) {
        this.setState('FATAL');
        throw err;
      }
      try {
        await this.adapter.initialize(signal);
        this.setState('READY');
      } catch (err) {
        if (isFireweaveError(err) && err.kind === 'Configuration') {
          this.setState('FATAL');
        } else {
          this.setState('ERROR');
        }
        throw isFireweaveError(err) ? err : new FireweaveError('Internal', { cause: err });
      } finally {
        this.initPromise = undefined;
      }
    })();
    return this.initPromise;
  }

  async shutdown(): Promise<void> {
    if (this.state === 'SHUTDOWN') return; // idempotent
    // The configured deadline bounds the whole flush+close sequence (M-1/L-4):
    // a wedged vendor client must not hang process exit.
    const timeoutMs = this.config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    const close = (async () => {
      try {
        await this.adapter.flush?.();
      } catch {
        // best-effort flush; never throw from shutdown
      }
      try {
        await this.adapter.shutdown();
      } catch {
        // swallow: shutdown must not throw
      }
    })();
    try {
      await Promise.race([close, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.setState('SHUTDOWN');
    }
  }

  /** Canonicalize + validate the merged context (throws FireweaveError). */
  resolveContext(invocationContext: ContextInput | undefined): CanonicalContext {
    const merged = mergeContexts(this.globalContext, this.clientContext, invocationContext);
    const result = validateContext(merged, this.contextPolicy);
    if (!result.ok) throw result.error;
    return result.value;
  }

  /**
   * Evaluate a flag to a canonical Decision. Never throws.
   *
   * Validates in the fixed order spec/control-points.md "Validation, before
   * any I/O" names, stopping at the first failure: (1) key, (2) default vs
   * type, (3) context, (4) lifecycle. Only once all four pass does this
   * reach the adapter (the one I/O call in this method).
   */
  async evaluate(
    controlPointKey: string,
    expectedType: ExpectedFlagType,
    defaultValue: JsonValue,
    invocationContext?: ContextInput,
    options: EvaluateOptions = {},
  ): Promise<Decision> {
    const invalid = invalidRead(controlPointKey, expectedType, defaultValue);
    if (invalid !== undefined) return this.errorDecision(controlPointKey, defaultValue, invalid);

    const context = this.readContext(invocationContext);
    if (isFireweaveError(context)) return this.errorDecision(controlPointKey, defaultValue, context);

    let resolution: AdapterResolution | FireweaveError;
    try {
      const resolveOpts = options.signal !== undefined ? { signal: options.signal } : {};
      resolution = await (this.config.results ?? this.adapter).resolve(controlPointKey, context, resolveOpts);
    } catch (err) {
      resolution = asFireweaveError(err);
    }
    return this.toDecision(controlPointKey, expectedType, defaultValue, resolution, options);
  }

  /**
   * All control points of one target, with one call (spec/result-cache.md
   * section 5). Never rejects: a failure is in the decisions of the reader.
   */
  async readTarget(invocationContext?: ContextInput): Promise<TargetReader> {
    const context = this.readContext(invocationContext);
    const source = this.config.results ?? this.adapter;
    let target: TargetResults;
    if (isFireweaveError(context)) {
      target = { results: new Map(), miss: context };
    } else if (this.adapter.resolveAll === undefined || source.resolveAll === undefined) {
      target = { results: new Map(), miss: new FireweaveError('UnsupportedCapability') };
    } else {
      try {
        target = await source.resolveAll(context);
      } catch (err) {
        target = { results: new Map(), miss: asFireweaveError(err) };
      }
    }
    return (controlPointKey, expectedType, defaultValue, options = {}) => {
      const resolution =
        invalidRead(controlPointKey, expectedType, defaultValue) ?? target.results.get(controlPointKey) ?? target.miss;
      return this.toDecision(controlPointKey, expectedType, defaultValue, resolution, options);
    };
  }

  /** Steps 3 and 4 of the validation: the context, then the lifecycle. */
  private readContext(invocationContext: ContextInput | undefined): CanonicalContext | FireweaveError {
    const merged = mergeContexts(this.globalContext, this.clientContext, invocationContext);
    const result = validateContext(merged, this.contextPolicy);
    return result.ok ? (this.lifecycleError() ?? result.value) : result.error;
  }

  private toDecision(
    controlPointKey: string,
    expectedType: ExpectedFlagType,
    defaultValue: JsonValue,
    resolution: AdapterResolution | FireweaveError,
    options: EvaluateOptions,
  ): Decision {
    if (isFireweaveError(resolution)) return this.errorDecision(controlPointKey, defaultValue, resolution);

    if (!resolution.found) {
      // spec/modes.md "Behaviour per mode": local's unknown-key row is
      // `default` / `reason: DEFAULT` — deliberately not an error, unlike
      // remote's `default` / `ERROR` / `ControlPointNotFound`. An adapter signals the
      // former by carrying `reason: 'DEFAULT'` on its miss (FireweaveLocalAdapter);
      // any adapter that leaves `reason` unset (InMemoryAdapter,
      // FireweaveRemoteAdapter) keeps the ControlPointNotFound/ERROR path below.
      if (resolution.reason === 'DEFAULT') {
        return { controlPointKey, value: defaultValue, reason: 'DEFAULT', metadata: {} };
      }
      const meta: Record<string, string | number | boolean> = {};
      if (resolution.quotaLimited === true) meta['fireweave.quotaLimited'] = true;
      return this.errorDecision(controlPointKey, defaultValue, new FireweaveError('ControlPointNotFound', { metadata: meta }));
    }

    const value = withDefaultFields(resolution.value ?? null, expectedType, defaultValue);
    if (!matchesExpectedType(value, expectedType)) {
      return this.errorDecision(controlPointKey, defaultValue, new FireweaveError('TypeMismatch'));
    }

    const metadata: Record<string, string | number | boolean> = {};
    if (resolution.version !== undefined) metadata['fireweave.controlPointVersion'] = resolution.version;
    // Detailed vendor fields travel together: they surface only when the
    // backend reported BOTH a vendor flag id and a matched condition index
    // (fixtures: eval-detailed-fields exposes them; eval-multivariate-string
    // [index, no id] and eval-payload-attached [id, no index] do not).
    if (resolution.vendorControlPointId !== undefined && resolution.conditionIndex !== undefined) {
      metadata['fireweave.vendorControlPointId'] = resolution.vendorControlPointId;
      if (resolution.reasonCode !== undefined) metadata['fireweave.reasonCode'] = resolution.reasonCode;
    }
    if (options.includePayload === true && resolution.payload !== undefined) {
      metadata['fireweave.payload'] =
        typeof resolution.payload === 'string' ? resolution.payload : stableStringify(resolution.payload);
    }
    if (resolution.quotaLimited === true) metadata['fireweave.quotaLimited'] = true;
    if (resolution.fromCache === true) metadata['fireweave.fromCache'] = true;

    let reason: DecisionReason;
    if (resolution.fromCache === true && resolution.reason === 'STALE') {
      reason = 'STALE'; // the last known result, also of a disabled control point
    } else if (resolution.enabled === false) {
      reason = 'DISABLED';
    } else if (resolution.reason !== undefined) {
      reason = resolution.reason;
    } else if (resolution.fromCache === true || this.state === 'STALE') {
      reason = 'STALE';
    } else {
      reason = 'TARGETING_MATCH';
    }

    const decision: Decision = { controlPointKey, value, reason, metadata };
    if (resolution.variant !== undefined) decision.variant = resolution.variant;

    return decision;
  }

  /**
   * Register a user or device so flag rules can target its DURABLE properties.
   *
   * Call once per login / device provisioning with the facts that outlive a
   * request (plan, beta membership, region, device model), then send the same
   * `targetingKey` on evaluation. Per-request context attributes still override
   * the registered properties for a single evaluation — the two identity paths
   * compose (spec/remote-protocol.md § Two identity paths).
   *
   * Resolves with `ok: false` instead of throwing: this runs in sign-in paths.
   * Adapters without the capability (in-memory, local dev) report
   * `Unsupported` so a dev harness does not silently look registered.
   */
  async registerTarget(
    targetingKey: string,
    options: RegisterTargetOptions = {},
  ): Promise<RegisterTargetResult> {
    const lifecycle = this.lifecycleError();
    if (lifecycle !== undefined) return { ok: false, error: lifecycle };
    if (this.adapter.registerTarget === undefined) {
      return { ok: false, error: new FireweaveError('UnsupportedCapability') };
    }
    return this.adapter.registerTarget(targetingKey, options);
  }

  private lifecycleError(): FireweaveError | undefined {
    switch (this.state) {
      case 'UNINITIALIZED':
      case 'INITIALIZING':
        return new FireweaveError('NotReady');
      case 'ERROR':
        return new FireweaveError('NotReady');
      case 'FATAL':
        return new FireweaveError('Configuration');
      case 'SHUTDOWN':
        return new FireweaveError('AlreadyClosed');
      default:
        return undefined;
    }
  }

  private errorDecision(controlPointKey: string, defaultValue: JsonValue, err: FireweaveError): Decision {
    const metadata: Record<string, string | number | boolean> = {
      'fireweave.errorKind': err.kind,
      ...err.metadata,
    };
    return {
      controlPointKey,
      value: defaultValue,
      reason: 'ERROR',
      errorCode: err.openFeatureErrorCode,
      errorKind: err.kind,
      errorMessage: err.message,
      metadata,
    };
  }
}
