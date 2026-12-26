"""FireweaveRuntime: shared engine behind FireweaveClient. Owns lifecycle
state machine, context layering, and the evaluation pipeline. Reads never
raise: evaluation always returns a :class:`Decision`
(spec/control-points.md "Return discipline").
"""

from __future__ import annotations

import enum
import json
import threading
from typing import Any, Callable, Mapping, Optional, Union

from ..domain.context import ContextLimits, DEFAULT_RESERVED_ATTRIBUTE_KEYS, EvaluationContext, merge_contexts
from ..domain.decision import Decision, Reason
from ..domain.errors import (
    CONTROL_POINT_METADATA_ERROR_KIND_KEY,
    AlreadyClosedError,
    ConfigurationError,
    FireweaveError,
    ControlPointNotFoundError,
    InternalError,
    InvalidContextError,
    NotReadyError,
    TypeMismatchError,
    UnsupportedCapabilityError,
)
from ..domain.types import ControlPointMetadata, FlagType
from ..domain.validation import (
    matches_expected_type,
    validate_context,
    validate_control_point_key,
    validate_default_value,
)
from .ports import (
    BackendAdapter,
    EvaluateOptions,
    FlagResolution,
    RegisterTargetOptions,
    RegisterTargetResult,
    TargetResolver,
)
from .result_cache import ResultCache

__all__ = ["LifecycleState", "FireweaveRuntime", "DEFAULT_SHUTDOWN_TIMEOUT_MS"]

# Default bound on shutdown (matches node's DEFAULT_SHUTDOWN_TIMEOUT_MS).
DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000

#: ``(key, type, default, options) -> Decision`` for one target. Never raises.
TargetReader = Callable[[str, FlagType, Any, Optional[EvaluateOptions]], Decision]


def _stable_json(value) -> str:
    """JSON-serialize with deterministic (sorted) key order at every nesting
    level and no extraneous whitespace — matches node's ``stableStringify``
    byte-for-byte (contracts/evaluation/eval-payload-attached.json's expected
    ``fireweave.payload`` string)."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _invalid_read(control_point_key, flag_type: FlagType, default_value) -> Optional[FireweaveError]:
    """Steps 1 and 2 of the validation: the key, then the default against the type."""
    key_result = validate_control_point_key(control_point_key)
    if not key_result.ok:
        return key_result.error
    return validate_default_value(flag_type, default_value).error


def _as_fireweave_error(exc: Exception) -> FireweaveError:
    if isinstance(exc, FireweaveError):
        return exc
    wrapped = InternalError("evaluation failed")
    wrapped.__cause__ = exc
    return wrapped


def _always(error: FireweaveError) -> TargetResolver:
    return lambda control_point_key: error


def _register_target_input_error(targeting_key, options) -> Optional[FireweaveError]:
    """register_target's input guard: a non-string targeting key, options
    that are not RegisterTargetOptions, or a body that cannot be sent as JSON
    (a datetime or set property value, a non-string property name, a cycle)
    is an InvalidContext ``ok=False``, never an exception into a sign-in
    path."""
    if not isinstance(targeting_key, str):
        return InvalidContextError("targeting key must be a string")
    if options is None:
        return None
    if not isinstance(options, RegisterTargetOptions):
        return InvalidContextError("register_target options must be RegisterTargetOptions")
    properties = options.properties
    if properties is not None and (
        not isinstance(properties, Mapping) or not all(isinstance(k, str) for k in properties)
    ):
        return InvalidContextError("register_target properties must be a mapping with string keys")
    try:
        json.dumps(
            {
                "kind": options.kind,
                "environment": options.environment,
                "properties": dict(properties) if properties is not None else None,
            },
            allow_nan=False,
        )
    except (TypeError, ValueError, RecursionError):
        return InvalidContextError("register_target properties must be JSON-serialisable")
    return None


class LifecycleState(enum.Enum):
    UNINITIALIZED = "UNINITIALIZED"
    INITIALIZING = "INITIALIZING"
    READY = "READY"
    STALE = "STALE"
    ERROR = "ERROR"
    FATAL = "FATAL"
    SHUTDOWN = "SHUTDOWN"

    @property
    def wire_name(self) -> str:
        """Provider-state name used by contracts fixtures."""
        return {
            LifecycleState.UNINITIALIZED: "NOT_READY",
            LifecycleState.INITIALIZING: "NOT_READY",
            LifecycleState.READY: "READY",
            LifecycleState.STALE: "STALE",
            LifecycleState.ERROR: "ERROR",
            LifecycleState.FATAL: "FATAL",
            LifecycleState.SHUTDOWN: "CLOSED",
        }[self]


class FireweaveRuntime:
    """Owns lifecycle, context layering, and the evaluation pipeline."""

    def __init__(
        self,
        adapter: BackendAdapter,
        *,
        limits: Optional[ContextLimits] = None,
        reserved_attribute_keys=(),
        require_targeting_key: bool = False,
        shutdown_timeout_ms: int = DEFAULT_SHUTDOWN_TIMEOUT_MS,
        global_context: Optional[EvaluationContext] = None,
        results: Optional[ResultCache] = None,
    ) -> None:
        self._adapter = adapter
        #: Where reads get their results. Default: the adapter. `init_fireweave` puts its result cache here.
        self._results = results
        self._limits = limits or ContextLimits()
        self._reserved_attribute_keys = tuple(DEFAULT_RESERVED_ATTRIBUTE_KEYS) + tuple(reserved_attribute_keys)
        self._require_targeting_key = require_targeting_key
        self._shutdown_timeout_ms = shutdown_timeout_ms
        self._global_context = global_context
        self._client_context: Optional[EvaluationContext] = None
        self._state = LifecycleState.UNINITIALIZED
        self._new_lock()
        if results is not None:
            results.on_fork = self._new_lock
        self._init_error: Optional[FireweaveError] = None

    def _new_lock(self) -> None:
        self._lock = threading.RLock()

    # -- lifecycle -----------------------------------------------------------

    @property
    def state(self) -> LifecycleState:
        with self._lock:
            return self._state

    @property
    def adapter(self) -> BackendAdapter:
        return self._adapter

    def initialize(self) -> None:
        """Transition UNINITIALIZED -> READY; FATAL on configuration failure.

        Raises the underlying :class:`FireweaveError` so `init_fireweave`
        (application/mode.py) can propagate it — initialisation fails loudly
        (spec/modes.md); the runtime state is updated first so later
        evaluations degrade safely.
        """
        with self._lock:
            if self._state is LifecycleState.SHUTDOWN:
                raise AlreadyClosedError()
            if self._state is LifecycleState.READY:
                return
            self._state = LifecycleState.INITIALIZING
        try:
            self._adapter.initialize()
        except FireweaveError as exc:
            with self._lock:
                self._state = LifecycleState.FATAL
                self._init_error = exc
            raise
        except Exception as exc:  # vendor exception: wrap, preserve cause
            wrapped = InternalError("initialization failed")
            wrapped.__cause__ = exc
            with self._lock:
                self._state = LifecycleState.FATAL
                self._init_error = wrapped
            raise wrapped from exc
        with self._lock:
            self._state = LifecycleState.READY
            self._init_error = None

    def lifecycle_gate(self) -> Optional[FireweaveError]:
        """Extension-call lifecycle gate (kept for `invoke_capability`, even
        though SUPPORTED_CAPABILITIES is empty in v1 and never reaches it
        today): READY/STALE pass (``None``); after shutdown the gate is
        ``AlreadyClosed``; any pre-ready state degrades with
        ``UnsupportedCapability``. Callers convert the returned error into a
        structured result — extension APIs never raise for lifecycle
        reasons."""
        state = self.state
        if state in (LifecycleState.READY, LifecycleState.STALE):
            return None
        if state is LifecycleState.SHUTDOWN:
            return AlreadyClosedError()
        return UnsupportedCapabilityError()

    def mark_stale(self) -> None:
        with self._lock:
            if self._state is LifecycleState.READY:
                self._state = LifecycleState.STALE

    def force_state(self, state: LifecycleState) -> None:
        """Test hook: pin the lifecycle state."""
        with self._lock:
            self._state = state

    def shutdown(self) -> None:
        """Deterministic, idempotent shutdown; never raises."""
        with self._lock:
            if self._state is LifecycleState.SHUTDOWN:
                return
            self._state = LifecycleState.SHUTDOWN
        if self._results is not None:
            self._results.shutdown()
        try:
            self._adapter.shutdown(self._shutdown_timeout_ms)
        except Exception:
            # Shutdown must not raise; adapter errors are swallowed by design.
            pass

    # -- context layering -----------------------------------------------------

    def set_global_context(self, context: Optional[EvaluationContext]) -> None:
        with self._lock:
            self._global_context = context

    def set_client_context(self, context: Optional[EvaluationContext]) -> None:
        with self._lock:
            self._client_context = context

    def merged_context(self, invocation: Optional[EvaluationContext]) -> EvaluationContext:
        with self._lock:
            global_ctx, client_ctx = self._global_context, self._client_context
        return merge_contexts(global_ctx, client_ctx, invocation)

    # -- target registration ---------------------------------------------------

    def register_target(
        self,
        targeting_key: str,
        options: Optional[RegisterTargetOptions] = None,
    ) -> RegisterTargetResult:
        """Register a user or device so rules can target its durable
        properties. Resolves ``ok=False`` instead of raising: this runs in
        sign-in paths, where a targeting concern must not break
        authentication (spec/modes.md "registerTarget in local mode").
        Adapters without the capability report `UnsupportedCapability`."""
        input_error = _register_target_input_error(targeting_key, options)
        if input_error is not None:
            return RegisterTargetResult(ok=False, error=input_error)
        gate = self._lifecycle_error()
        if gate is not None:
            return RegisterTargetResult(ok=False, error=gate)
        register = getattr(self._adapter, "register_target", None)
        if not callable(register):
            return RegisterTargetResult(ok=False, error=UnsupportedCapabilityError())
        return register(targeting_key, options)

    def _lifecycle_error(self) -> Optional[FireweaveError]:
        """Evaluation/registration lifecycle gate (NotReady / AlreadyClosed)."""
        state = self.state
        if state in (LifecycleState.READY, LifecycleState.STALE):
            return None
        if state is LifecycleState.SHUTDOWN:
            return AlreadyClosedError()
        if state is LifecycleState.FATAL:
            return self._init_error or ConfigurationError()
        return NotReadyError()

    # -- evaluation pipeline -----------------------------------------------------

    def evaluate(
        self,
        control_point_key: str,
        flag_type: FlagType,
        default_value,
        invocation_context: Optional[EvaluationContext] = None,
        options: Optional[EvaluateOptions] = None,
    ) -> Decision:
        """Evaluate a flag. Never raises; failures return the default.

        Validates in the fixed order spec/control-points.md "Validation,
        before any I/O" names, stopping at the first failure: (1) key, (2)
        default vs type, (3) context, (4) lifecycle. Only once all four pass
        does this reach the adapter (the one I/O call in this method).

        ``options.include_payload`` (task-10b item 5) attaches the resolved
        flag's payload, when any, to ``control_point_metadata['fireweave.payload']``.
        """
        invalid = _invalid_read(control_point_key, flag_type, default_value)
        if invalid is not None:
            return self._error_decision(default_value, invalid)
        context = self._read_context(invocation_context)
        if isinstance(context, FireweaveError):
            return self._error_decision(default_value, context)

        resolution: Union[FlagResolution, FireweaveError]
        try:
            resolution = (self._results or self._adapter).resolve(control_point_key, context)
        except Exception as exc:
            resolution = _as_fireweave_error(exc)
        return self._decision_from_resolution(resolution, flag_type, default_value, options)

    def read_target(self, invocation_context: Optional[EvaluationContext] = None) -> TargetReader:
        """All control points of one target, with one call
        (spec/result-cache.md section 5). Never raises: a failure is in the
        decisions of the reader."""
        context = self._read_context(invocation_context)
        resolve_all = getattr(self._adapter, "resolve_all", None)
        resolver: TargetResolver
        try:
            if isinstance(context, FireweaveError):
                resolver = _always(context)
            elif not callable(resolve_all):
                resolver = _always(UnsupportedCapabilityError())
            elif self._results is not None:
                resolver = self._results.resolve_all(context)
            else:
                target = resolve_all(context)
                resolver = lambda key: target.results.get(key, target.miss)  # noqa: E731
        except Exception as exc:
            resolver = _always(_as_fireweave_error(exc))

        def read(
            control_point_key: str, flag_type: FlagType, default_value: Any, options: Optional[EvaluateOptions] = None
        ) -> Decision:
            invalid = _invalid_read(control_point_key, flag_type, default_value)
            resolution = resolver(control_point_key) if invalid is None else invalid
            return self._decision_from_resolution(resolution, flag_type, default_value, options)

        return read

    def _read_context(self, invocation_context: Optional[EvaluationContext]) -> Union[EvaluationContext, FireweaveError]:
        """Steps 3 and 4 of the validation: the context, then the lifecycle."""
        with self._lock:
            layers = (self._global_context, self._client_context, invocation_context)
        if any(layer is not None and not isinstance(layer, EvaluationContext) for layer in layers):
            # A dict (or anything else) where an EvaluationContext belongs, in
            # any layer, is an invalid context, never an exception out of a read.
            return InvalidContextError("context must be a fireweave.EvaluationContext")
        result = validate_context(
            merge_contexts(*layers),
            limits=self._limits,
            reserved_keys=self._reserved_attribute_keys,
            require_targeting_key=self._require_targeting_key,
        )
        if not result.ok:
            return result.error
        return self._lifecycle_error() or result.value

    # -- helpers ---------------------------------------------------------------

    def _decision_from_resolution(
        self,
        resolution: Union[FlagResolution, FireweaveError],
        flag_type: FlagType,
        default_value,
        options: Optional[EvaluateOptions] = None,
    ) -> Decision:
        if isinstance(resolution, FireweaveError):
            return self._error_decision(default_value, resolution)
        if not resolution.matched:
            # spec/modes.md "Behaviour per mode": local's unknown-key row is
            # default/reason DEFAULT — deliberately not an error. Any adapter
            # that reports `matched=False` gets this branch (the strict
            # seam); an adapter signalling a genuine backend-side "unknown
            # key" instead RAISES ControlPointNotFoundError, which is caught above
            # and takes the ERROR branch below.
            return Decision(value=default_value, variant=None, reason=Reason.DEFAULT)

        if not matches_expected_type(resolution.value, flag_type):
            return self._error_decision(default_value, TypeMismatchError())

        value = resolution.value
        if flag_type is FlagType.OBJECT and isinstance(value, dict) and isinstance(default_value, dict):
            value = {**default_value, **value}  # RC-29: the first-level fields that only the default has

        if resolution.fireweave_reason:
            reason = resolution.fireweave_reason
        elif not resolution.enabled:
            reason = Reason.DISABLED
        elif resolution.from_cache or self.state is LifecycleState.STALE:
            reason = Reason.STALE
        else:
            reason = Reason.TARGETING_MATCH

        metadata: ControlPointMetadata = {}
        if resolution.version is not None:
            metadata["fireweave.controlPointVersion"] = resolution.version
        # Detailed enrichment: only when the backend supplied a flag id, a
        # matched-condition index, AND a reason code together.
        if (
            resolution.vendor_control_point_id is not None
            and resolution.condition_index is not None
            and resolution.reason_code is not None
        ):
            metadata["fireweave.vendorControlPointId"] = resolution.vendor_control_point_id
            metadata["fireweave.reasonCode"] = resolution.reason_code
        if resolution.from_cache:
            metadata["fireweave.fromCache"] = True
        if options is not None and options.include_payload and resolution.payload is not None:
            metadata["fireweave.payload"] = (
                resolution.payload if isinstance(resolution.payload, str) else _stable_json(resolution.payload)
            )
        metadata.update(resolution.extra_metadata)

        return Decision(value=value, variant=resolution.variant, reason=reason, control_point_metadata=metadata)

    def _error_decision(self, default_value, error: FireweaveError) -> Decision:
        metadata: ControlPointMetadata = {CONTROL_POINT_METADATA_ERROR_KIND_KEY: error.kind.value}
        if isinstance(error, ControlPointNotFoundError) and error.quota_limited:
            metadata["fireweave.quotaLimited"] = True
        return Decision(
            value=default_value,
            variant=None,
            reason=Reason.ERROR,
            error_code=error.openfeature_error_code,
            error_message=error.message,
            error_kind=error.kind,
            control_point_metadata=metadata,
        )
