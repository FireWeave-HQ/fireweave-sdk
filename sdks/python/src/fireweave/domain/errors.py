"""Fireweave canonical error taxonomy (spec/errors.schema.json, 15 kinds).

Rules implemented here:

- **Defaults do not throw**: the runtime converts these errors into default-valued
  decisions; control-point reads never raise for abnormal evaluation
  (spec/control-points.md "Return discipline").
- **No secrets in messages**: every message that crosses a public boundary goes
  through :func:`redact_secrets`; error kinds carry canonical safe default
  messages and never echo credentials.
- Causes are preserved idiomatically via ``raise ... from`` (``__cause__``).

The ``openfeature_error_code`` vocabulary is the wire vocabulary fixed by
spec/errors.schema.json (mirrors OpenFeature's ErrorCode strings) — carrying it
is not "exposing an OpenFeature provider" (spec/control-points.md "Scope of
v1" forbids the latter, not the shared error-code spelling).
"""

from __future__ import annotations

import enum
import re
from typing import Optional

__all__ = [
    "ErrorKind",
    "FireweaveError",
    "NotReadyError",
    "ControlPointNotFoundError",
    "TypeMismatchError",
    "InvalidContextError",
    "TargetingKeyMissingError",
    "AuthenticationError",
    "AuthorizationError",
    "RateLimitedError",
    "TimeoutError_",
    "NetworkError",
    "BackendUnavailableError",
    "MalformedResponseError",
    "UnsupportedCapabilityError",
    "ConfigurationError",
    "AlreadyClosedError",
    "InternalError",
    "default_message",
    "openfeature_error_code",
    "redact_secrets",
    "CONTROL_POINT_METADATA_ERROR_KIND_KEY",
]

CONTROL_POINT_METADATA_ERROR_KIND_KEY = "fireweave.errorKind"


class ErrorKind(str, enum.Enum):
    """Canonical PascalCase error kinds (spec/errors.schema.json)."""

    NOT_READY = "NotReady"
    CONTROL_POINT_NOT_FOUND = "ControlPointNotFound"
    TYPE_MISMATCH = "TypeMismatch"
    INVALID_CONTEXT = "InvalidContext"
    AUTHENTICATION = "Authentication"
    AUTHORIZATION = "Authorization"
    RATE_LIMITED = "RateLimited"
    TIMEOUT = "Timeout"
    NETWORK = "Network"
    BACKEND_UNAVAILABLE = "BackendUnavailable"
    MALFORMED_RESPONSE = "MalformedResponse"
    UNSUPPORTED_CAPABILITY = "UnsupportedCapability"
    CONFIGURATION = "Configuration"
    ALREADY_CLOSED = "AlreadyClosed"
    INTERNAL = "Internal"


_DEFAULT_MESSAGES = {
    ErrorKind.NOT_READY: "provider not ready",
    ErrorKind.CONTROL_POINT_NOT_FOUND: "flag not found",
    ErrorKind.TYPE_MISMATCH: "flag type mismatch",
    ErrorKind.INVALID_CONTEXT: "invalid evaluation context",
    ErrorKind.AUTHENTICATION: "authentication failed",
    ErrorKind.AUTHORIZATION: "authorization failed",
    ErrorKind.RATE_LIMITED: "rate limited",
    ErrorKind.TIMEOUT: "request timed out",
    ErrorKind.NETWORK: "network error",
    ErrorKind.BACKEND_UNAVAILABLE: "backend unavailable",
    ErrorKind.MALFORMED_RESPONSE: "malformed backend response",
    ErrorKind.UNSUPPORTED_CAPABILITY: "unsupported capability",
    ErrorKind.CONFIGURATION: "invalid configuration",
    ErrorKind.ALREADY_CLOSED: "provider already closed",
    ErrorKind.INTERNAL: "internal error",
}

# OpenFeature error-code strings (spec/errors.schema.json). ``Configuration``
# maps to PROVIDER_FATAL on the init-fatal path and GENERAL at runtime;
# ``InvalidContext`` maps to TARGETING_KEY_MISSING when the targeting key is
# required and missing.
_OF_ERROR_CODES = {
    ErrorKind.NOT_READY: "PROVIDER_NOT_READY",
    ErrorKind.CONTROL_POINT_NOT_FOUND: "FLAG_NOT_FOUND",
    ErrorKind.TYPE_MISMATCH: "TYPE_MISMATCH",
    ErrorKind.INVALID_CONTEXT: "INVALID_CONTEXT",
    ErrorKind.AUTHENTICATION: "GENERAL",
    ErrorKind.AUTHORIZATION: "GENERAL",
    ErrorKind.RATE_LIMITED: "GENERAL",
    ErrorKind.TIMEOUT: "GENERAL",
    ErrorKind.NETWORK: "GENERAL",
    ErrorKind.BACKEND_UNAVAILABLE: "GENERAL",
    ErrorKind.MALFORMED_RESPONSE: "PARSE_ERROR",
    ErrorKind.UNSUPPORTED_CAPABILITY: "GENERAL",
    ErrorKind.CONFIGURATION: "GENERAL",  # runtime path; init-fatal -> PROVIDER_FATAL
    ErrorKind.ALREADY_CLOSED: "PROVIDER_NOT_READY",
    ErrorKind.INTERNAL: "GENERAL",
}

_RETRYABLE = {
    ErrorKind.NOT_READY,
    ErrorKind.RATE_LIMITED,
    ErrorKind.TIMEOUT,
    ErrorKind.NETWORK,
    ErrorKind.BACKEND_UNAVAILABLE,
}

# The redaction contract (contracts/errors.json `rules.redaction`,
# contracts/errors.md rule 2, start-profile SP-26). Applied in this order:
# bearer tokens, URL userinfo, named assignments, then key-shaped values. A
# variable NAME is never redacted on its own; only its value is.
# tests/test_redaction_contract.py runs every contract vector through
# redact_secrets. `(?<![A-Za-z0-9_])` spells JavaScript's ASCII `\b` (the node
# reference), since Python's `\b` is Unicode-aware.
REDACTION_PLACEHOLDER = "[REDACTED]"

#: Variables whose assigned value is scrubbed: ``NAME=value``, ``NAME: value``,
#: ``NAME = "value"``, ``NAME='value'``.
_ASSIGNMENT_NAMES = ("FIREWEAVE_KEY", "FIREWEAVE_BROWSER_KEY", "FW_PROJECT_API_KEY")

#: Key families; a prefix only counts when one or more of [A-Za-z0-9_-] follows
#: it, so prose such as ``project-api-key_…`` stays readable.
_VALUE_PREFIXES = (
    "project-api-key_",
    "fw_public_",
    "fw_ingest_pub_",
    "fw_org_",
    "cli_at_",
    "phc_",
    "phx_",
    "phs_",
)

_BEARER = re.compile(r"(?<![A-Za-z0-9_])Bearer(\s+)[A-Za-z0-9._~+/=-]+")
# scheme://userinfo@host: userinfo cannot hold whitespace, '/', '?', '#' or '@'.
_URL_USERINFO = re.compile(r"(?<![A-Za-z0-9_])([A-Za-z][A-Za-z0-9+.-]*://)[^\s/?#@]+@")
# The name stays, as do the separator and any opening quote; the value runs to
# whitespace, a quote, a comma or a semicolon. The lookbehind keeps a longer
# name that merely ends in one of these (MY_FIREWEAVE_KEY) out of scope.
_ASSIGNMENT = re.compile(
    r"(?<![A-Za-z0-9_])(" + "|".join(map(re.escape, _ASSIGNMENT_NAMES)) + r")(\s*[=:]\s*)([\"']?)[^\s\"',;]+"
)
# No leading boundary: a key glued to other text is still a key.
_KEY_VALUE = re.compile("(?:" + "|".join(map(re.escape, _VALUE_PREFIXES)) + r")[A-Za-z0-9_-]+")


def redact_secrets(text: Optional[str]) -> Optional[str]:
    """Scrub secrets per the redaction contract, then collapse whitespace runs
    and trim (so a message stays on one log line)."""
    if text is None:
        return None
    out = _BEARER.sub(lambda m: f"Bearer{m.group(1)}{REDACTION_PLACEHOLDER}", text)
    out = _URL_USERINFO.sub(lambda m: f"{m.group(1)}{REDACTION_PLACEHOLDER}@", out)
    out = _ASSIGNMENT.sub(lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)}{REDACTION_PLACEHOLDER}", out)
    out = _KEY_VALUE.sub(REDACTION_PLACEHOLDER, out)
    return re.sub(r"\s+", " ", out).strip()


def default_message(kind: ErrorKind) -> str:
    """Canonical safe default message for an error kind."""
    return _DEFAULT_MESSAGES[kind]


def openfeature_error_code(
    kind: ErrorKind,
    *,
    targeting_key_missing: bool = False,
    init_fatal: bool = False,
) -> str:
    """Map a Fireweave error kind to an OpenFeature error code string."""
    if kind is ErrorKind.INVALID_CONTEXT and targeting_key_missing:
        return "TARGETING_KEY_MISSING"
    if kind is ErrorKind.CONFIGURATION and init_fatal:
        return "PROVIDER_FATAL"
    return _OF_ERROR_CODES[kind]


class FireweaveError(Exception):
    """Base class for all Fireweave errors.

    Instances carry the canonical ``kind`` and a secret-safe ``message``.
    Constructors run the message through :func:`redact_secrets` defensively.
    """

    kind: ErrorKind = ErrorKind.INTERNAL
    #: The status that fw-server refused a call with, where the kind does not say it.
    http_status: Optional[int] = None
    #: The call ended before a status: the failure is about the server, not about one control point.
    no_answer: bool = False

    def __init__(self, message: Optional[str] = None, *, kind: Optional[ErrorKind] = None):
        if kind is not None:
            self.kind = kind
        self.message: str = redact_secrets(message) or default_message(self.kind)
        super().__init__(self.message)

    @property
    def retryable(self) -> bool:
        return self.kind in _RETRYABLE

    @property
    def openfeature_error_code(self) -> str:
        return openfeature_error_code(self.kind)


class NotReadyError(FireweaveError):
    kind = ErrorKind.NOT_READY


class ControlPointNotFoundError(FireweaveError):
    kind = ErrorKind.CONTROL_POINT_NOT_FOUND

    def __init__(self, message: Optional[str] = None, *, quota_limited: bool = False, missing: bool = False):
        super().__init__(message)
        self.quota_limited = quota_limited
        #: The answer has no word about the control point, so it does not say that it does not exist.
        self.missing = missing


class TypeMismatchError(FireweaveError):
    kind = ErrorKind.TYPE_MISMATCH


class InvalidContextError(FireweaveError):
    kind = ErrorKind.INVALID_CONTEXT


class TargetingKeyMissingError(InvalidContextError):
    """InvalidContext subtype: OF code TARGETING_KEY_MISSING."""

    def __init__(self, message: Optional[str] = None):
        super().__init__(message or "targeting key missing")

    @property
    def openfeature_error_code(self) -> str:
        return "TARGETING_KEY_MISSING"


class AuthenticationError(FireweaveError):
    kind = ErrorKind.AUTHENTICATION


class AuthorizationError(FireweaveError):
    kind = ErrorKind.AUTHORIZATION


class RateLimitedError(FireweaveError):
    kind = ErrorKind.RATE_LIMITED


class TimeoutError_(FireweaveError):
    """Named with a trailing underscore to avoid shadowing builtins.TimeoutError."""

    kind = ErrorKind.TIMEOUT


class NetworkError(FireweaveError):
    kind = ErrorKind.NETWORK


class BackendUnavailableError(FireweaveError):
    kind = ErrorKind.BACKEND_UNAVAILABLE


class MalformedResponseError(FireweaveError):
    kind = ErrorKind.MALFORMED_RESPONSE


class UnsupportedCapabilityError(FireweaveError):
    kind = ErrorKind.UNSUPPORTED_CAPABILITY


class ConfigurationError(FireweaveError):
    kind = ErrorKind.CONFIGURATION

    def __init__(self, message: Optional[str] = None, *, init_fatal: bool = False):
        super().__init__(message)
        self.init_fatal = init_fatal

    @property
    def openfeature_error_code(self) -> str:
        return openfeature_error_code(self.kind, init_fatal=self.init_fatal)


class AlreadyClosedError(FireweaveError):
    kind = ErrorKind.ALREADY_CLOSED


class InternalError(FireweaveError):
    kind = ErrorKind.INTERNAL
