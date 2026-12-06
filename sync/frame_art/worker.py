from __future__ import annotations

import asyncio
import json
import logging
import ssl
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from frame_art.config import Config
from frame_art.sync import WorkerError, WorkerImage

log = logging.getLogger("frame_art.worker")

MAX_IMAGE_BYTES = 20 * 1024 * 1024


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


class HttpWorker:
    """Talk to the Worker with an Access service token. The secret stays in the headers."""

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
            headers={
                "CF-Access-Client-Id": self._config.access_client_id,
                "CF-Access-Client-Secret": self._config.access_client_secret,
                "Accept": "application/json, image/jpeg",
            },
        )
        try:
            with self._opener(request, timeout=timeout) as response:
                status = getattr(response, "status", 200)
                content_type = response.headers.get("content-type", "")
                body = response.read(MAX_IMAGE_BYTES + 1)
        except HTTPError as exc:
            raise WorkerError(f"{method} {path} returned {exc.code}") from exc
        except URLError as exc:
            log.debug("%s %s failed: %s", method, path, type(exc.reason).__name__)
            raise WorkerError(f"{method} {path} failed") from exc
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
