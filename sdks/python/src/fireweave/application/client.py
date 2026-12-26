"""FireweaveClient — control-point evaluation and target registration
(spec/control-points.md): the only two v1 capabilities. Facade methods
degrade instead of raising.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, FrozenSet, Optional

from ..domain.context import EvaluationContext
from ..domain.decision import Decision
from ..domain.errors import ErrorKind, FireweaveError, UnsupportedCapabilityError
from ..domain.types import FlagType, JsonValue
from .ports import EvaluateOptions, RegisterTargetOptions, RegisterTargetResult
from .runtime import FireweaveRuntime, TargetReader

__all__ = ["FireweaveClient", "ExtensionResult", "TargetControlPoints"]


@dataclass(frozen=True)
class ExtensionResult:
    """Result of :meth:`FireweaveClient.invoke_capability`."""

    ok: bool
    error_kind: Optional[ErrorKind] = None
    error_code: Optional[str] = None
    error_message: Optional[str] = None
    degraded: bool = False


def _failure(err: FireweaveError, degraded: bool = False) -> ExtensionResult:
    return ExtensionResult(
        ok=False,
        error_kind=err.kind,
        error_code=err.openfeature_error_code,
        error_message=err.message,
        degraded=degraded,
    )


class TargetControlPoints:
    """All control points of one target, from one call
    (``control_points.for_target``). The nine read methods without a context.
    They answer at once, and their values never change: one page never shows
    two values of one control point."""

    def __init__(self, read: TargetReader) -> None:
        self._read = read

    def evaluate(
        self, control_point_key: str, flag_type: FlagType, default: Any, options: Optional[EvaluateOptions] = None
    ) -> Decision:
        return self._read(control_point_key, flag_type, default, options)

    def get_boolean_value(self, control_point_key: str, default: bool) -> bool:
        return self.evaluate(control_point_key, FlagType.BOOLEAN, default).value

    def get_string_value(self, control_point_key: str, default: str) -> str:
        return self.evaluate(control_point_key, FlagType.STRING, default).value

    def get_number_value(self, control_point_key: str, default: Any) -> Any:
        return self.evaluate(control_point_key, FlagType.NUMBER, default).value

    def get_object_value(self, control_point_key: str, default: JsonValue) -> JsonValue:
        return self.evaluate(control_point_key, FlagType.OBJECT, default).value

    def get_boolean_details(self, control_point_key: str, default: bool) -> Decision:
        return self.evaluate(control_point_key, FlagType.BOOLEAN, default)

    def get_string_details(self, control_point_key: str, default: str) -> Decision:
        return self.evaluate(control_point_key, FlagType.STRING, default)

    def get_number_details(self, control_point_key: str, default: Any) -> Decision:
        return self.evaluate(control_point_key, FlagType.NUMBER, default)

    def get_object_details(self, control_point_key: str, default: JsonValue) -> Decision:
        return self.evaluate(control_point_key, FlagType.OBJECT, default)


class _ControlPointsNamespace:
    """Typed evaluation helpers — the nine methods (spec/control-points.md
    "The nine methods"), as ``client.control_points``.
    """

    def __init__(self, runtime: FireweaveRuntime) -> None:
        self._runtime = runtime

    def for_target(self, context: Optional[EvaluationContext] = None) -> TargetControlPoints:
        """Read many control points of one target with one call. Never raises:
        after a failed call the reads give the last known results, or the
        defaults."""
        return TargetControlPoints(self._runtime.read_target(context))

    def evaluate(
        self,
        control_point_key: str,
        flag_type: FlagType,
        default: Any,
        context: Optional[EvaluationContext] = None,
        options: Optional[EvaluateOptions] = None,
    ) -> Decision:
        """Evaluate a flag to a canonical Decision — the general form the
        eight ``get_*`` methods delegate to.

        ``options`` is the reserved fifth argument for cross-language surface
        parity (conformance/surface/control-points.surface.json pins
        ``evaluate(key, type, default, context?, options?)`` across every
        language). ``options.include_payload`` (task-10b item 5) is the one
        real field: it attaches the resolved flag's payload, when any, to
        ``control_point_metadata['fireweave.payload']`` — a deterministic sorted-key
        JSON string, matching node's ``EvaluateOptions.includePayload``. The
        python control-point surface is synchronous (server SDK — blocking
        I/O like node's ``await`` is fine), so there is no in-flight-call
        `signal` to carry, and v1 reads are side-effect-free by design (no
        per-call exposure opt-in to carry either) — those two remain N/A.
        """
        return self._runtime.evaluate(control_point_key, flag_type, default, context, options)

    def get_boolean_value(self, control_point_key: str, default: bool, context: Optional[EvaluationContext] = None) -> bool:
        return self.evaluate(control_point_key, FlagType.BOOLEAN, default, context).value

    def get_string_value(self, control_point_key: str, default: str, context: Optional[EvaluationContext] = None) -> str:
        return self.evaluate(control_point_key, FlagType.STRING, default, context).value

    def get_number_value(self, control_point_key: str, default: Any, context: Optional[EvaluationContext] = None) -> Any:
        return self.evaluate(control_point_key, FlagType.NUMBER, default, context).value

    def get_object_value(
        self, control_point_key: str, default: JsonValue, context: Optional[EvaluationContext] = None
    ) -> JsonValue:
        return self.evaluate(control_point_key, FlagType.OBJECT, default, context).value

    def get_boolean_details(
        self, control_point_key: str, default: bool, context: Optional[EvaluationContext] = None
    ) -> Decision:
        return self.evaluate(control_point_key, FlagType.BOOLEAN, default, context)

    def get_string_details(
        self, control_point_key: str, default: str, context: Optional[EvaluationContext] = None
    ) -> Decision:
        return self.evaluate(control_point_key, FlagType.STRING, default, context)

    def get_number_details(
        self, control_point_key: str, default: Any, context: Optional[EvaluationContext] = None
    ) -> Decision:
        return self.evaluate(control_point_key, FlagType.NUMBER, default, context)

    def get_object_details(
        self, control_point_key: str, default: JsonValue, context: Optional[EvaluationContext] = None
    ) -> Decision:
        return self.evaluate(control_point_key, FlagType.OBJECT, default, context)


# Names invoke_capability will dispatch instead of degrading with
# UnsupportedCapability. Empty in v1: releases, exposures, signals,
# capabilities discovery, and guardrails are all out of scope
# (spec/control-points.md) and MUST NOT be exposed, so a cut namespace's
# capability string resolves exactly like any other unknown string.
SUPPORTED_CAPABILITIES: FrozenSet[str] = frozenset()


class FireweaveClient:
    """Top-level Fireweave client: control-point evaluation + target
    registration — the only two v1 capabilities (spec/control-points.md
    "Scope of v1"). No hidden globals: callers construct the runtime (or go
    through `init_fireweave`), so tests inject fakes.
    """

    def __init__(self, runtime: FireweaveRuntime) -> None:
        self._runtime = runtime
        self.control_points = _ControlPointsNamespace(runtime)

    @property
    def runtime(self) -> FireweaveRuntime:
        return self._runtime

    def initialize(self) -> None:
        self._runtime.initialize()

    def set_context(self, context: Optional[EvaluationContext]) -> None:
        """Bind the client-layer evaluation context (merge order: middle)."""
        self._runtime.set_client_context(context)

    def register_target(
        self, targeting_key: str, options: Optional[RegisterTargetOptions] = None
    ) -> RegisterTargetResult:
        """Register durable targeting facts for a target (spec/modes.md).

        Resolves ``ok=False`` rather than raising: this runs in sign-in
        paths, where a targeting concern must not break authentication. In
        local mode this records in-process and traces the call; nothing
        reaches fw-server (see `FireweaveLocalAdapter.register_target`).
        """
        return self._runtime.register_target(targeting_key, options)

    def invoke_capability(self, capability: str, **args: Any) -> ExtensionResult:
        """Dynamic capability dispatch. Unknown capabilities — currently all
        of them, v1's SUPPORTED_CAPABILITIES is empty — degrade with
        UnsupportedCapability, never raise."""
        del args
        if capability not in SUPPORTED_CAPABILITIES:
            return _failure(UnsupportedCapabilityError(), degraded=True)
        gate = self._runtime.lifecycle_gate()
        if gate is not None:
            return _failure(gate, degraded=True)
        return ExtensionResult(ok=True)

    def shutdown(self) -> None:
        self._runtime.shutdown()

    def __enter__(self) -> "FireweaveClient":
        return self

    def __exit__(self, *exc_info: Any) -> None:
        self.shutdown()
