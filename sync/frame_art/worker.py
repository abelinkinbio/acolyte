from __future__ import annotations

import asyncio
import json
import logging
import ssl
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from frame_art import __version__
from frame_art.config import Config
from frame_art.sync import WorkerError, WorkerImage

log = logging.getLogger("frame_art.worker")

MAX_IMAGE_BYTES = 20 * 1024 * 1024
_CHALLENGE_SAMPLE_BYTES = 8192

# Browser Integrity Check blocks the default Python-urllib User-Agent. Every
# request this process sends uses this value instead.
USER_AGENT = f"frame-sync/{__version__} (+https://github.com/abelinkinbio/acolyte)"

# Phrases Cloudflare puts on a Browser Integrity Check block (error 1010) or
# an interstitial challenge page. Matched against a short, lowercased sample.
_CHALLENGE_MARKERS = (
    b"browser integrity",
    b"browser's signature",
    b"browser\xe2\x80\x99s signature",
    b"error 1010",
    b"error code: 1010",
    b"cf-error-1010",
    b"just a moment",
    b"attention required",
    b"cf-browser-verification",
    b"challenge-platform",
    b"enable javascript and cookies",
)


def _http_error_sample(exc: HTTPError) -> tuple[str, bytes]:
    """Content type and a short body sample from a urllib HTTP error."""
    content_type = _header_value(exc.headers, "content-type")
    try:
        body = exc.read(_CHALLENGE_SAMPLE_BYTES)
    except OSError:
        return content_type, b""
    if not isinstance(body, bytes):
        return content_type, b""
    return content_type, body


def build_ssl_context() -> ssl.SSLContext:
    """TLS context for talking to the Worker.

    Prefer `truststore`, which uses the operating system trust store. On macOS
    that includes a Gateway/WARP Cloudflare root certificate as well as the
    normal CAs. python.org builds ship no CA bundle, so the stdlib default fails
    there. If `truststore` is not importable, fall back to certifi's bundle.
    """
    try:
        import truststore
    except ImportError:
        import certifi

        log.info("truststore unavailable; using the certifi CA bundle")
        return ssl.create_default_context(cafile=certifi.where())
    return truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)


def accept_for(path: str) -> str:
    """Content type this client wants for a Worker path.

    ``/list`` and the pin routes return JSON. ``/img`` and ``/thumb`` bytes are JPEG.
    """
    route = path.split("?", 1)[0].rstrip("/")
    image = route.startswith("/img/") or route.startswith("/thumb/")
    action = route.endswith(("/pin", "/unpin", "/delete"))
    if image and not action:
        return "image/jpeg"
    return "application/json"


def request_headers(config: Config, path: str) -> dict[str, str]:
    """Headers for every Worker request. Callers must not build their own."""
    return {
        "User-Agent": USER_AGENT,
        "Accept": accept_for(path),
        "CF-Access-Client-Id": config.access_client_id,
        "CF-Access-Client-Secret": config.access_client_secret,
    }


def _header_value(headers: object, name: str) -> str:
    getter = getattr(headers, "get", None)
    if getter is None:
        return ""
    value = getter(name)
    if not isinstance(value, str):
        return ""
    return value


def is_browser_integrity_block(
    status: int,
    content_type: str,
    body: bytes,
    headers: object = None,
) -> bool:
    """True for a Cloudflare 403 challenge or Browser Integrity Check HTML page."""
    if status != 403:
        return False
    if _header_value(headers, "cf-mitigated").lower() == "challenge":
        return True
    sample = body[:_CHALLENGE_SAMPLE_BYTES].lower()
    is_html = "html" in content_type.lower() or sample.lstrip().startswith((b"<!doctype html", b"<html"))
    if not is_html:
        return False
    return any(marker in sample for marker in _CHALLENGE_MARKERS)


def _browser_integrity_error(method: str, path: str, status: int) -> WorkerError:
    return WorkerError(
        f"{method} {path} was blocked by Cloudflare Browser Integrity Check (HTTP {status})"
    )


class HttpWorker:
    """Talk to the Worker with an Access service token.

    The secret stays in the headers. Every request sends ``USER_AGENT`` so
    Cloudflare Browser Integrity Check does not reject the default urllib agent.
    """

    def __init__(self, config: Config, opener=None):
        self._config = config
        self._opener = opener if opener is not None else self._default_open

    def _default_open(self, request: Request, timeout: float):
        # Build the context on first use so tests that inject an opener never need it.
        if getattr(self, "_context", None) is None:
            self._context = build_ssl_context()
        return urlopen(request, timeout=timeout, context=self._context)

    def _request(self, method: str, path: str, timeout: float) -> tuple[int, str, bytes]:
        request = Request(
            f"{self._config.worker_url}{path}",
            method=method,
            headers=request_headers(self._config, path),
        )
        try:
            with self._opener(request, timeout=timeout) as response:
                status = getattr(response, "status", 200)
                headers = getattr(response, "headers", None)
                content_type = _header_value(headers, "content-type")
                body = response.read(MAX_IMAGE_BYTES + 1)
        except HTTPError as exc:
            content_type, body = _http_error_sample(exc)
            if is_browser_integrity_block(exc.code, content_type, body, exc.headers):
                raise _browser_integrity_error(method, path, exc.code) from exc
            raise WorkerError(f"{method} {path} returned {exc.code}") from exc
        except URLError as exc:
            log.debug("%s %s failed: %s", method, path, type(exc.reason).__name__)
            raise WorkerError(f"{method} {path} failed") from exc
        if is_browser_integrity_block(status, content_type, body, headers):
            raise _browser_integrity_error(method, path, status)
        if len(body) > MAX_IMAGE_BYTES:
            raise WorkerError(f"{method} {path} was larger than {MAX_IMAGE_BYTES} bytes")
        if status >= 400:
            raise WorkerError(f"{method} {path} returned {status}")
        return status, content_type, body

    async def _call(self, method: str, path: str, timeout: float) -> tuple[int, str, bytes]:
        return await asyncio.to_thread(self._request, method, path, timeout)

    async def list_images(self) -> list[WorkerImage]:
        images: list[WorkerImage] = []
        cursor: str | None = None
        for _ in range(20):
            path = "/list?limit=50"
            if cursor:
                from urllib.parse import quote

                path += f"&cursor={quote(cursor, safe='')}"
            _status, content_type, body = await self._call("GET", path, 30)
            if "json" not in content_type:
                raise WorkerError("worker list was not json; Access may be showing a login page")
            try:
                payload = json.loads(body)
            except json.JSONDecodeError as exc:
                raise WorkerError("worker list was not json") from exc
            if not isinstance(payload, dict) or not isinstance(payload.get("items"), list):
                raise WorkerError("worker list payload was unexpected")
            for item in payload["items"]:
                if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                    continue
                images.append(
                    WorkerImage(
                        id=item["id"],
                        pinned=bool(item.get("pinned")),
                        created_at=item.get("created_at") if isinstance(item.get("created_at"), str) else "",
                    )
                )
            if not payload.get("has_more"):
                return images
            next_cursor = payload.get("cursor")
            if not isinstance(next_cursor, str) or not next_cursor:
                return images
            cursor = next_cursor
        log.warning("stopped listing after 20 pages")
        return images

    async def download(self, image_id: str) -> bytes:
        _status, content_type, body = await self._call("GET", f"/img/{image_id}", 60)
        if content_type.split(";")[0].strip() not in {"image/jpeg", "image/jpg"}:
            raise WorkerError(f"worker image was {content_type or 'unknown'}, not a jpeg")
        return body

    async def unpin(self, image_id: str) -> None:
        await self._call("POST", f"/img/{image_id}/unpin", 30)
