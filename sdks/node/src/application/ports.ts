import type { FireweaveError } from '../domain/errors.js';
import type { CanonicalContext, DecisionReason, Exposure, FlagValueType, JsonValue, Signal } from '../domain/types.js';
import type { TargetKind } from '../domain/target.js';

export interface RegisterTargetOptions {
  /** Defaults to 'user'. */
  kind?: TargetKind;
  /** Durable targeting facts: plan, beta membership, region, device model. */
  properties?: Record<string, JsonValue>;
  /** Client-declared environment (production, staging, …). */
  environment?: string;
  signal?: AbortSignal;
}

export interface RegisterTargetResult {
  /**
   * `false` means the target was NOT registered — rules that depend on its
   * properties will not match until a later attempt succeeds. Callers in a
   * login path normally ignore this; a careful caller logs it, because a
   * silently unregistered target is exactly how targeting rules end up
   * matching nobody.
   */
  readonly ok: boolean;
  readonly error?: FireweaveError;
}

/** Result of a backend flag resolution (success path; faults throw FireweaveError). */
export interface AdapterResolution {
  found: boolean;
  /** Flag enabled state; false ⇒ DISABLED reason with the flag's stored value. */
  enabled?: boolean;
  value?: JsonValue;
  variant?: string;
  /** Declared flag type when known (in-memory fixtures); adapters may omit. */
  flagType?: FlagValueType | 'integer' | 'float';
  /**
   * Adapter-suggested reason override (e.g. SPLIT, STALE) on a `found: true`
   * resolution. On a `found: false` miss, `reason: 'DEFAULT'` instead signals
   * the runtime to return the caller's default with reason `DEFAULT` — not an
   * error — per local mode's unknown-key row (spec/modes.md; see
   * FireweaveLocalAdapter.resolve).
   */
  reason?: DecisionReason;
  /** Vendor reason code (e.g. "condition_match"). */
  reasonCode?: string;
  /** Vendor condition index when the vendor reports one. */
  conditionIndex?: number;
  /** Flag definition version. */
  version?: number;
  /** Vendor-side numeric flag id. */
  vendorControlPointId?: number;
  /** Optional flag payload (object or pre-serialized JSON string). */
  payload?: JsonValue;
  /** True when the /flags response reported quota limiting. */
  quotaLimited?: boolean;
  /** With `found: false`: the answer has no decision for this control point at all. */
  missing?: boolean;
  /** True when served from a stale/last-good cache. */
  fromCache?: boolean;
}

export interface ResolveOptions {
  signal?: AbortSignal;
}

/** The results of all control points of one target. */
export interface TargetResults {
  readonly results: ReadonlyMap<string, AdapterResolution | FireweaveError>;
  /** What a control point that is not in `results` gives. */
  readonly miss: AdapterResolution | FireweaveError;
}

export interface AdapterRuntimeFeatures {
  remoteEvaluation?: boolean;
  localEvaluation?: boolean;
  localOnly?: boolean;
  /** @deprecated No adapter of the SDK records exposures. */
  exposureEmission?: boolean;
  sideEffectFreeReads?: boolean;
  groupAnalytics?: boolean;
}

/**
 * Backend adapter boundary. Adapters translate
 * canonical requests to vendor protocols; they never see OpenFeature types.
 */
export interface BackendAdapter {
  /** Third-party adapters use 'other'; the vendor is fw-server's concern. */
  readonly name: 'inmemory' | 'fireweave' | 'other';
  /** Bring the backend to a usable state. Reject with FireweaveError on failure. */
  initialize(signal?: AbortSignal): Promise<void>;
  /** Resolve one flag. Throws FireweaveError for transport/auth/parse faults. */
  resolve(controlPointKey: string, context: CanonicalContext, options?: ResolveOptions): Promise<AdapterResolution>;
  /**
   * Resolve all control points of one target, for `forTarget` (optional
   * capability). Throws like `resolve`.
   */
  resolveAll?(context: CanonicalContext, options?: ResolveOptions): Promise<TargetResults>;
  /**
   * Register a user or device so rules can target its durable properties
   * (optional capability). Resolves with `ok: false` rather than throwing —
   * registration sits in login paths and must not break sign-in.
   */
  registerTarget?(
    targetingKey: string,
    options?: RegisterTargetOptions,
  ): Promise<RegisterTargetResult>;
  /** @deprecated The SDK does not call it any more. */
  recordExposure?(exposure: Exposure): void;
  /** @deprecated The SDK does not call it any more. */
  recordSignal?(signal: Signal): void;
  /** Called once, before `shutdown`, for an adapter that buffers. */
  flush?(): Promise<void>;
  /** Release resources; must be idempotent. */
  shutdown(): Promise<void>;
  /** Runtime feature capabilities contributed by this adapter. */
  features(): AdapterRuntimeFeatures;
}
