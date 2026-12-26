"""Fireweave remote backend adapter — default production path.

HTTP client for fw-server ``POST /v1/control-points/evaluate`` and
``POST /v1/targets/register``. Auth: ``Authorization: Bearer <api_key>``.
Speaks only the vendor-neutral Fireweave remote protocol — no vendor SDK,
key, or host ever enters the application process; which backend fw-server
forwards to is fw-server's concern (spec/remote-protocol.md).
"""

from __future__ import annotations

import io
import json
import socket
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from functools import partial
from time import monotonic
from typing import Any, Callable, Dict, List, Optional, Union
from urllib.parse import urlparse

from ...domain.context import EvaluationContext
from ...domain.errors import (
    AlreadyClosedError,
    AuthenticationError,
    AuthorizationError,
    BackendUnavailableError,
    ConfigurationError,
    FireweaveError,
    ControlPointNotFoundError,
    MalformedResponseError,
    NetworkError,
    NotReadyError,
    RateLimitedError,
    TargetingKeyMissingError,
    TimeoutError_,
)
from ...application.ports import FlagResolution, RegisterTargetOptions, RegisterTargetResult, TargetResults
from ..hosts import assert_host_allowed

__all__ = ["FireweaveRemoteAdapter"]

_EVALUATE_PATH = "/v1/control-points/evaluate"
_REGISTER_TARGET_PATH = "/v1/targets/register"


class _RefuseRedirects(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect. urllib's default handler re-sends the request
    headers, ``Authorization`` included, to whatever host the ``Location``
    names; the allowlist checked at init would not see that host. A 3xx is
    left to surface as an HTTPError, which ``_request`` maps to
    BackendUnavailable like any other non-2xx answer. urllib's own methods
    would read the ``Location`` first, and fail on a broken one."""

    def http_error_302(self, req, fp, code, msg, headers):  # type: ignore[override]
        return None

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


class LimitedRequest(urllib.request.Request):
    """A request with a time limit that the SDK decides. urllib's timeout is
    for each wait for bytes, so an answer in small pieces has no end."""

    #: The seconds that the next wait may take; raises TimeoutError when there are none.
    left: Callable[[], float]
    #: Gets the socket once it is connected.
    on_connect: Callable[[socket.socket], None] = staticmethod(lambda sock: None)  # type: ignore[assignment]


def seconds_until(deadline: float) -> float:
    left = deadline - monotonic()
    if left <= 0:
        raise TimeoutError("timed out")
    return left


def _connect(left: Callable[[], float], address: Any, *_: Any) -> socket.socket:
    """socket.create_connection, but all addresses of the host share the time
    that is left: one that never answers leaves time for the next one."""
    addresses = socket.getaddrinfo(address[0], address[1], 0, socket.SOCK_STREAM)
    error = OSError("the host has no address")
    for tried, (family, kind, proto, _name, where) in enumerate(addresses):
        sock = None
        try:
            sock = socket.socket(family, kind, proto)
            sock.settimeout(left() / (len(addresses) - tried))
            sock.connect(where)
            sock.settimeout(left())
            return sock
        except OSError as exc:
            if sock is not None:
                sock.close()
            error = exc
    raise error


class _LimitedSocket:
    """What http.client uses of a socket, with a new timeout before each wait."""

    def __init__(self, sock: socket.socket, left: Callable[[], float]) -> None:
        self._sock = sock
        self._left = left
        self.close = sock.close

    def sendall(self, data: bytes) -> None:
        self._sock.settimeout(self._left())
        self._sock.sendall(data)

    def makefile(self, mode: str) -> io.BufferedReader:
        return io.BufferedReader(_LimitedReader(self._sock, self._left))


class _LimitedReader(io.RawIOBase):
    def __init__(self, sock: socket.socket, left: Callable[[], float]) -> None:
        self._sock = sock
        self._left = left
        self._raw = sock.makefile("rb", buffering=0)

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> Optional[int]:
        self._sock.settimeout(self._left())
        return self._raw.readinto(buffer)

    def close(self) -> None:
        self._raw.close()
        super().close()


class _Limits:
    """For urllib's HTTP and HTTPS handlers: a LimitedRequest gets its limits, any other request nothing new."""

    def do_open(self, http_class: Any, req: Any, **http_conn_args: Any) -> Any:
        if not isinstance(req, LimitedRequest):
            return super().do_open(http_class, req, **http_conn_args)  # type: ignore[misc]

        def build(host: str, **options: Any) -> Any:
            connection = http_class(host, **options)
            connect = connection.connect

            def connect_with_limits() -> None:
                connect()
                req.on_connect(connection.sock)
                connection.sock = _LimitedSocket(connection.sock, req.left)

            connection._create_connection = partial(_connect, req.left)
            connection.connect = connect_with_limits
            return connection

        return super().do_open(build, req, **http_conn_args)  # type: ignore[misc]


class _HttpHandler(_Limits, urllib.request.HTTPHandler):
    pass


_HANDLERS: List[Any] = [_RefuseRedirects, _HttpHandler]
if hasattr(urllib.request, "HTTPSHandler"):  # not in a Python without ssl

    class _HttpsHandler(_Limits, urllib.request.HTTPSHandler):
        pass

    _HANDLERS.append(_HttpsHandler)


_OPENER: Dict[str, urllib.request.OpenerDirector] = {}


def _opener() -> urllib.request.OpenerDirector:
    """Built on first use, not at import, then shared like urlopen's own.
    ``build_opener`` keeps urllib's other default handlers, ProxyHandler
    included, so proxies still come from the environment."""
    opener = _OPENER.get("opener")
    if opener is None:
        opener = _OPENER.setdefault("opener", urllib.request.build_opener(*_HANDLERS))
    return opener


def _default_allowed_hosts_for(api_url: str) -> Optional[tuple]:
    """Adapter-level default when the caller supplies no `allowed_hosts`:
    the URL's own hostname plus loopback — NOT the canonical
    `infrastructure/hosts.DEFAULT_ALLOWED_HOSTS` list. `application/mode.py`
    (the sanctioned entry point) already enforces the stricter canonical
    default before this adapter is ever constructed; this fallback only
    matters for direct adapter construction that bypasses `init_fireweave`.
    """
    try:
        hostname = urlparse(api_url).hostname
    except ValueError:
        hostname = None
    if not hostname:
        return None
    return (hostname, "localhost", "127.0.0.1", "::1")


@dataclass
class FireweaveRemoteAdapter:
    """Vendor-neutral remote adapter speaking the Fireweave wire protocol."""

    api_url: Optional[str] = None
    api_key: Optional[str] = None
    allowed_hosts: Optional[tuple] = None
    request_timeout_ms: int = 3000
    # Test injection: callable(url, data, headers, timeout) -> (status, body_dict)
    transport: Any = None
    #: request_timeout_ms is for an evaluate call as a whole, its body included. Without it, as in 3.1, it is
    #: for each wait for bytes. With a refresh interval many reads wait for one call, so it must end.
    limit_whole_call: bool = field(default=False, init=False, repr=False)

    backend_name: str = "fireweave"
    _ready: bool = field(default=False, init=False, repr=False)
    _closed: bool = field(default=False, init=False, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False)

    def initialize(self) -> None:
        if self._closed:
            raise AlreadyClosedError()
        api_url = (self.api_url or "").rstrip("/")
        api_key = self.api_key or ""
        if not api_url or not api_key:
            raise ConfigurationError("invalid configuration", init_fatal=True)
        allow = self.allowed_hosts
        if allow is None:
            allow = _default_allowed_hosts_for(api_url)
        assert_host_allowed(api_url, allow, init_fatal=True)
        self.api_url = api_url
        self.api_key = api_key
        self._ready = True

    def resolve(self, control_point_key: str, context: EvaluationContext) -> FlagResolution:
        data = self._request_decisions(context, control_point_key)
        decisions = data.get("decisions") or []
        item = next((d for d in decisions if d.get("controlPointKey") == control_point_key), None)
        result = self._to_result(item, bool(data.get("quotaLimited")))
        if isinstance(result, FireweaveError):
            raise result
        return result

    def resolve_all(self, context: EvaluationContext) -> TargetResults:
        """A request without keys: fw-server answers all control points of the target."""
        data = self._request_decisions(context)
        decisions = data.get("decisions")
        if not isinstance(decisions, list):
            raise MalformedResponseError()
        quota_limited = bool(data.get("quotaLimited"))
        return TargetResults(
            results={d["controlPointKey"]: self._to_result(d, quota_limited) for d in decisions},
            miss=ControlPointNotFoundError(quota_limited=quota_limited),
        )

    def _request_decisions(self, context: EvaluationContext, control_point_key: Optional[str] = None) -> Dict[str, Any]:
        if self._closed:
            raise AlreadyClosedError()
        if not self._ready:
            raise NotReadyError()
        targeting = context.targeting_key or ""
        if not targeting:
            raise TargetingKeyMissingError()

        attributes: Dict[str, Any] = {}
        groups = None
        group_properties = None
        for k, v in (context.attributes or {}).items():
            if k in ("groups", "fireweave.groups") and isinstance(v, dict):
                groups = v
                continue
            if k in ("groupProperties", "fireweave.groupProperties") and isinstance(v, dict):
                group_properties = v
                continue
            if k.startswith("$") or k.startswith("fireweave."):
                continue
            attributes[k] = v

        body: Dict[str, Any] = {"targetingKey": targeting}
        if control_point_key is not None:
            body["controlPointKeys"] = [control_point_key]
        if attributes:
            body["attributes"] = attributes
        if groups:
            body["groups"] = groups
        if group_properties:
            body["groupProperties"] = group_properties

        return self._request(_EVALUATE_PATH, body)

    @staticmethod
    def _to_result(item: Optional[Dict[str, Any]], quota_limited: bool) -> Union[FlagResolution, FireweaveError]:
        if item is None or item.get("found") is False:
            # key unknown to the backend -> ERROR/ControlPointNotFound
            # (spec/control-points.md return-discipline table) — deliberately
            # NOT `matched=False` (that path means the local-mode "no
            # decision, use the caller's default" seam, which does not apply
            # to remote's "unknown key" row).
            return ControlPointNotFoundError(quota_limited=quota_limited, missing=item is None)

        meta = item.get("controlPointMetadata") or {}
        return FlagResolution(
            value=item.get("value"),
            variant=item.get("variant"),
            enabled=bool(item.get("enabled", True)),
            matched=True,
            version=meta.get("fireweave.controlPointVersion"),
            vendor_control_point_id=meta.get("fireweave.vendorControlPointId"),
            reason_code=meta.get("fireweave.reasonCode"),
            payload=item.get("payload"),
            fireweave_reason=item.get("reason"),
        )

    def register_target(
        self,
        targeting_key: str,
        options: Optional[RegisterTargetOptions] = None,
    ) -> RegisterTargetResult:
        """Register a user or device for durable property targeting.

        Never raises for transport failures: registration sits in login
        paths, and an analytics call must not break sign-in. Retried ONCE
        when the error taxonomy marks the failure retryable; a rejected
        payload or bad key is not retried, since it would be rejected
        identically.
        """
        if self._closed:
            return RegisterTargetResult(ok=False, error=AlreadyClosedError())
        if not self._ready:
            return RegisterTargetResult(ok=False, error=NotReadyError())
        if targeting_key == "":
            return RegisterTargetResult(ok=False, error=TargetingKeyMissingError())

        opts = options or RegisterTargetOptions()
        body: Dict[str, Any] = {"targetingKey": targeting_key}
        if opts.kind is not None:
            body["kind"] = opts.kind
        if opts.environment is not None:
            body["environment"] = opts.environment
        if opts.properties:
            body["properties"] = dict(opts.properties)

        last_error: Optional[FireweaveError] = None
        for _attempt in range(2):
            try:
                self._request(_REGISTER_TARGET_PATH, body)
                return RegisterTargetResult(ok=True)
            except FireweaveError as err:
                last_error = err
                if not err.retryable:
                    break
            except Exception:
                last_error = BackendUnavailableError()
                break
        return RegisterTargetResult(ok=False, error=last_error)

    def shutdown(self, timeout_ms: int) -> None:
        del timeout_ms
        if self._closed:
            return
        self._closed = True
        self._ready = False

    def is_closed(self) -> bool:
        return self._closed

    def _request(self, path: str, body: Dict[str, Any]) -> Dict[str, Any]:
        url = f"{self.api_url}{path}"
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}",
        }
        timeout = max(self.request_timeout_ms / 1000.0, 0.001)
        status: Optional[int] = None
        try:
            if self.transport is not None:
                status, parsed = self.transport(url, body, headers, timeout)
            else:
                limited = self.limit_whole_call and path == _EVALUATE_PATH
                req = (LimitedRequest if limited else urllib.request.Request)(
                    url,
                    data=json.dumps(body).encode("utf-8"),
                    headers=headers,
                    method="POST",
                )
                if isinstance(req, LimitedRequest):
                    req.left = partial(seconds_until, monotonic() + timeout)
                raw = ""
                try:
                    with _opener().open(req, timeout=timeout) as resp:
                        status = resp.status
                        raw = resp.read().decode("utf-8")
                except urllib.error.HTTPError as e:
                    # The status says it all. The body can be a proxy's HTML page, or hang.
                    status = e.code
                    e.close()
                except TimeoutError as e:
                    raise TimeoutError_() from e
                except urllib.error.URLError as e:
                    reason = getattr(e, "reason", e)
                    if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
                        raise TimeoutError_() from e
                    raise NetworkError() from e
                try:
                    parsed = json.loads(raw) if raw else {}
                except json.JSONDecodeError as e:
                    raise MalformedResponseError() from e
        except Exception as e:
            # For the result cache. The kind does not say it: a body that hangs is a Timeout too, and
            # a connection that closes before the status stays a plain exception (Internal).
            e.no_answer = status is None  # type: ignore[attr-defined]
            raise
        if status == 401:
            raise AuthenticationError()
        if status == 403:
            raise AuthorizationError()
        if status == 429:
            raise RateLimitedError()
        if not 200 <= status < 300:
            error = BackendUnavailableError()
            error.http_status = status
            raise error
        if not isinstance(parsed, dict):
            raise MalformedResponseError()
        return parsed
