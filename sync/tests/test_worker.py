from __future__ import annotations

import json
from pathlib import Path
from urllib.error import URLError

import pytest

from frame_art.config import Config
from frame_art.sync import WorkerError
from frame_art.worker import HttpWorker


def config(secret: str = "client-secret-value") -> Config:
    return Config(
        worker_url="https://frame.example",
        access_client_id="client-id",
        access_client_secret=secret,
        tv_host="192.168.1.90",
        tv_port=8002,
        poll_seconds=120,
        keep_last=10,
        backoff_max_seconds=900,
        state_path=Path("state.json"),
        log_path=Path("frame-art.log"),
    )


class Body:
    def __init__(self, status: int, content_type: str, payload: bytes):
        self.status = status
        self.headers = {"content-type": content_type}
        self._payload = payload

    def read(self, _limit: int = -1) -> bytes:
        return self._payload

    def __enter__(self) -> Body:
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        return None


@pytest.mark.asyncio
async def test_list_paginates_and_download_requires_jpeg():
    pages = [
        {
            "items": [{"id": "1000000000002-bbbbbbbbbbbb", "pinned": False, "created_at": "t"}],
            "cursor": "next",
            "has_more": True,
        },
        {
            "items": [{"id": "1000000000001-aaaaaaaaaaaa", "pinned": True, "created_at": "t"}],
            "cursor": None,
            "has_more": False,
        },
    ]
    seen: list[str] = []

    def opener(request, timeout):
        del timeout
        seen.append(request.full_url)
        assert request.get_header("Cf-access-client-id") == "client-id"
        assert request.get_header("Cf-access-client-secret") == "client-secret-value"
        if request.full_url.endswith("/img/1000000000001-aaaaaaaaaaaa"):
            return Body(200, "image/jpeg", b"\xff\xd8\xff\xd9")
        if "text/html" in request.full_url:
            return Body(200, "text/html", b"<html>login</html>")
        payload = pages.pop(0)
        return Body(200, "application/json", json.dumps(payload).encode())

    worker = HttpWorker(config(), opener=opener)
    images = await worker.list_images()
    assert [item.id for item in images] == [
        "1000000000002-bbbbbbbbbbbb",
        "1000000000001-aaaaaaaaaaaa",
    ]
    assert images[1].pinned is True
    data = await worker.download("1000000000001-aaaaaaaaaaaa")
    assert data.startswith(b"\xff\xd8")
    assert any("cursor=" in url for url in seen)


@pytest.mark.asyncio
async def test_errors_omit_the_service_token(caplog: pytest.LogCaptureFixture):
    secret = "super-secret-token"

    def opener(request, timeout):
        del request, timeout
        raise URLError("down")

    worker = HttpWorker(config(secret), opener=opener)
    with pytest.raises(WorkerError) as raised:
        await worker.list_images()
    assert secret not in str(raised.value)
    assert secret not in caplog.text


@pytest.mark.asyncio
async def test_html_login_page_is_not_treated_as_a_list():
    def opener(request, timeout):
        del request, timeout
        return Body(200, "text/html", b"<html>Access</html>")

    worker = HttpWorker(config(), opener=opener)
    with pytest.raises(WorkerError, match="login"):
        await worker.list_images()
