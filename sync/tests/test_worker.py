from __future__ import annotations

import io
import json
from pathlib import Path
from urllib.error import HTTPError, URLError

import pytest

from frame_art import __version__
from frame_art.config import Config
from frame_art.sync import WorkerError
from frame_art.worker import USER_AGENT, HttpWorker, accept_for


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


def assert_request_headers(request, path: str) -> None:
    user_agent = request.get_header("User-agent")
    accept = request.get_header("Accept")
    assert user_agent == USER_AGENT
    assert user_agent == f"frame-sync/{__version__} (+https://github.com/abelinkinbio/acolyte)"
    assert "Python-urllib" not in user_agent
    assert accept == accept_for(path)
    assert request.get_header("Cf-access-client-id") == "client-id"
    assert request.get_header("Cf-access-client-secret") == "client-secret-value"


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
        path = request.full_url.removeprefix("https://frame.example")
        assert_request_headers(request, path)
        if path.startswith("/list"):
            assert request.get_header("Accept") == "application/json"
        if path.startswith("/img/"):
            assert request.get_header("Accept") == "image/jpeg"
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


def test_ssl_context_prefers_truststore():
    import ssl

    import truststore

    from frame_art.worker import build_ssl_context

    context = build_ssl_context()
    assert isinstance(context, truststore.SSLContext)
    assert context.verify_mode == ssl.CERT_REQUIRED
    assert context.check_hostname is True


def test_ssl_context_falls_back_to_certifi(monkeypatch):
    import builtins
    import ssl

    import certifi

    from frame_art import worker

    real_import = builtins.__import__

    def no_truststore(name, *args, **kwargs):
        if name == "truststore":
            raise ImportError("truststore is not installed")
        return real_import(name, *args, **kwargs)

    seen = {}
    real_create = ssl.create_default_context

    def spy_create(*args, **kwargs):
        seen["cafile"] = kwargs.get("cafile")
        return real_create(*args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", no_truststore)
    monkeypatch.setattr(worker.ssl, "create_default_context", spy_create)
    context = worker.build_ssl_context()
    assert seen["cafile"] == certifi.where()
    assert isinstance(context, ssl.SSLContext)
    assert context.verify_mode == ssl.CERT_REQUIRED


def test_default_opener_uses_the_tls_context(monkeypatch):
    from frame_art import worker

    captured = {}

    class Response(Body):
        pass

    def fake_urlopen(request, timeout, context):
        captured["context"] = context
        captured["request"] = request
        return Response(200, "application/json", b'{"items": [], "cursor": null, "has_more": false}')

    sentinel = object()
    monkeypatch.setattr(worker, "urlopen", fake_urlopen)
    monkeypatch.setattr(worker, "build_ssl_context", lambda: sentinel)
    http = worker.HttpWorker(config())
    http._request("GET", "/list?limit=50", 5)
    assert captured["context"] is sentinel
    assert_request_headers(captured["request"], "/list?limit=50")


def _challenge_html() -> bytes:
    return (
        b"<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head>"
        b"<body>Error 1010. The owner of this website has banned your access based on "
        b"your browser's signature.</body></html>"
    )


@pytest.mark.asyncio
async def test_list_and_image_and_unpin_send_the_shared_user_agent():
    paths: list[str] = []

    def opener(request, timeout):
        del timeout
        path = request.full_url.removeprefix("https://frame.example")
        paths.append(path)
        assert_request_headers(request, path)
        if path.startswith("/list"):
            payload = {"items": [], "cursor": None, "has_more": False}
            return Body(200, "application/json", json.dumps(payload).encode())
        if path.endswith("/unpin"):
            assert request.get_method() == "POST"
            assert request.get_header("Accept") == "application/json"
            return Body(200, "application/json", b"{}")
        assert request.get_header("Accept") == "image/jpeg"
        return Body(200, "image/jpeg", b"\xff\xd8\xff\xd9")

    worker = HttpWorker(config(), opener=opener)
    assert await worker.list_images() == []
    image = await worker.download("1000000000001-aaaaaaaaaaaa")
    assert image.startswith(b"\xff\xd8")
    await worker.unpin("1000000000001-aaaaaaaaaaaa")
    assert paths == [
        "/list?limit=50",
        "/img/1000000000001-aaaaaaaaaaaa",
        "/img/1000000000001-aaaaaaaaaaaa/unpin",
    ]


@pytest.mark.asyncio
async def test_cloudflare_challenge_403_names_browser_integrity_check():
    secret = "super-secret-token"
    html = _challenge_html() + secret.encode()

    def opener(request, timeout):
        del timeout
        assert request.get_header("User-agent") == USER_AGENT
        raise HTTPError(
            request.full_url,
            403,
            "Forbidden",
            {"content-type": "text/html; charset=UTF-8"},
            io.BytesIO(html),
        )

    worker = HttpWorker(config(secret), opener=opener)
    with pytest.raises(WorkerError, match="Browser Integrity Check") as raised:
        await worker.list_images()
    assert secret not in str(raised.value)
    assert "Python-urllib" not in str(raised.value)
    assert html.decode() not in str(raised.value)


@pytest.mark.asyncio
async def test_cloudflare_challenge_header_on_a_403_response():
    def opener(request, timeout):
        del request, timeout
        body = Body(403, "text/html", b"<html>blocked</html>")
        body.headers["cf-mitigated"] = "challenge"
        return body

    worker = HttpWorker(config(), opener=opener)
    with pytest.raises(WorkerError, match="Browser Integrity Check"):
        await worker.download("1000000000001-aaaaaaaaaaaa")


@pytest.mark.asyncio
async def test_plain_html_403_is_not_called_a_browser_integrity_block():
    def opener(request, timeout):
        del timeout
        raise HTTPError(
            request.full_url,
            403,
            "Forbidden",
            {"content-type": "text/html"},
            io.BytesIO(b"<html>nope</html>"),
        )

    worker = HttpWorker(config(), opener=opener)
    with pytest.raises(WorkerError, match="returned 403") as raised:
        await worker.list_images()
    assert "Browser Integrity Check" not in str(raised.value)


@pytest.mark.asyncio
async def test_json_403_is_not_called_a_browser_integrity_block():
    def opener(request, timeout):
        del timeout
        raise HTTPError(
            request.full_url,
            403,
            "Forbidden",
            {"content-type": "application/json"},
            io.BytesIO(b'{"error":"forbidden"}'),
        )

    worker = HttpWorker(config(), opener=opener)
    with pytest.raises(WorkerError, match="returned 403") as raised:
        await worker.list_images()
    assert "Browser Integrity Check" not in str(raised.value)
