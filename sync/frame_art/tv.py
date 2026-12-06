from __future__ import annotations

import asyncio
import logging

from frame_art.sync import TvUnavailable

log = logging.getLogger("frame_art.tv")


class SamsungFrameArt:
    """Art channel only. Never toggles power, never toggles Art Mode, never opens port 7678.

    samsungtvws 3.0.x exposes Frame uploads on the synchronous SamsungTVArt client. The art
    websocket is wss on port 8002 (`com.samsung.art-app`) and does not use the remote-control
    token prompt. Calls run in a worker thread so the sync client can block on the TV.
    """

    def __init__(self, host: str, port: int = 8002, timeout: float = 20):
        if port == 7678:  # never use the remote-control API
            raise ValueError("port 7678 is the remote-control API and is never used")
        self.host = host
        self.port = port
        self.timeout = timeout
        self._art: object | None = None

    def _open(self) -> object:
        from samsungtvws import SamsungTVArt

        art = SamsungTVArt(
            host=self.host,
            port=self.port,
            token=None,
            token_file=None,
            timeout=self.timeout,
            key_press_delay=0,
            name="frame-art",
        )
        try:
            art.open()
        except Exception as exc:
            log.warning("art channel unreachable: %s", type(exc).__name__)
            raise TvUnavailable("art channel unreachable") from exc
        return art

    async def __aenter__(self) -> SamsungFrameArt:
        self._art = await asyncio.to_thread(self._open)
        return self

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> None:
        art = self._art
        self._art = None
        if art is not None:
            await asyncio.to_thread(art.close)
        return None

    def _require(self) -> object:
        if self._art is None:
            raise TvUnavailable("art channel is not open")
        return self._art

    async def upload_jpeg(self, data: bytes) -> str:
        art = self._require()

        def _upload() -> str:
            content_id = art.upload(data, file_type="JPEG", matte="none", portrait_matte="none")
            if not isinstance(content_id, str) or not content_id:
                raise TvUnavailable("art upload returned no content id")
            return content_id

        try:
            return await asyncio.to_thread(_upload)
        except TvUnavailable:
            raise
        except Exception as exc:
            log.warning("art upload failed: %s", type(exc).__name__)
            raise TvUnavailable("art upload failed") from exc

    async def select_image(self, content_id: str) -> None:
        art = self._require()

        def _select() -> None:
            art.select_image(content_id, show=True)

        try:
            await asyncio.to_thread(_select)
        except Exception as exc:
            log.warning("art select failed: %s", type(exc).__name__)
            raise TvUnavailable("art select failed") from exc

    async def delete_own(self, content_ids: list[str]) -> None:
        if not content_ids:
            return
        art = self._require()

        def _delete() -> None:
            deleted = art.delete_list(content_ids)
            if deleted is False:
                raise TvUnavailable("art delete was rejected")

        try:
            await asyncio.to_thread(_delete)
        except Exception as exc:
            log.warning("art delete failed: %s", type(exc).__name__)
            raise TvUnavailable("art delete failed") from exc
