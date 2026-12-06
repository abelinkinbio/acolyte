from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from frame_art.state import State, Upload
from frame_art.sync import (
    TvUnavailable,
    WorkerError,
    WorkerImage,
    apply_backoff,
    choose_work,
    prune_ids,
    sync_once,
)


def image(image_id: str, pinned: bool = False) -> WorkerImage:
    return WorkerImage(id=image_id, pinned=pinned, created_at="2026-12-06T00:00:00+00:00")


class FakeWorker:
    def __init__(self, items: list[WorkerImage], fail_list: bool = False):
        self.items = items
        self.fail_list = fail_list
        self.downloads: list[str] = []
        self.unpinned: list[str] = []

    async def list_images(self) -> list[WorkerImage]:
        if self.fail_list:
            raise WorkerError("list failed")
        return list(self.items)

    async def download(self, image_id: str) -> bytes:
        self.downloads.append(image_id)
        return b"jpeg-" + image_id.encode()

    async def unpin(self, image_id: str) -> None:
        self.unpinned.append(image_id)


class FakeTv:
    def __init__(self, fail_on_enter: bool = False, fail_upload_after: int | None = None):
        self.fail_on_enter = fail_on_enter
        self.fail_upload_after = fail_upload_after
        self.entered = 0
        self.uploads: list[bytes] = []
        self.selected: list[str] = []
        self.deleted: list[str] = []
        self.calls: list[str] = []

    async def __aenter__(self) -> FakeTv:
        self.entered += 1
        self.calls.append("enter")
        if self.fail_on_enter:
            raise TvUnavailable("connection refused")
        return self

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.calls.append("exit")
        return None

    async def upload_jpeg(self, data: bytes) -> str:
        self.calls.append("upload")
        if self.fail_upload_after is not None and len(self.uploads) >= self.fail_upload_after:
            raise TvUnavailable("connection dropped")
        self.uploads.append(data)
        return f"MY_F{len(self.uploads):04d}"

    async def select_image(self, content_id: str) -> None:
        self.calls.append("select")
        self.selected.append(content_id)

    async def delete_own(self, content_ids: list[str]) -> None:
        self.calls.append("delete")
        self.deleted.extend(content_ids)


def test_choose_work_keeps_new_and_pinned_in_order():
    state = State(uploads=[Upload("1000000000001-aaaaaaaaaaaa", "MY_F0001", "t")])
    items = [
        image("1000000000003-cccccccccccc"),
        image("1000000000001-aaaaaaaaaaaa", pinned=True),
        image("1000000000001-aaaaaaaaaaaa"),
        image("1000000000002-bbbbbbbbbbbb"),
    ]
    chosen = choose_work(items, state)
    assert [item.id for item in chosen] == [
        "1000000000003-cccccccccccc",
        "1000000000001-aaaaaaaaaaaa",
        "1000000000002-bbbbbbbbbbbb",
    ]


def test_prune_only_returns_our_oldest_content_ids():
    uploads = [
        Upload(f"100000000000{i}-{'a' * 12}", f"MY_F{i:04d}", "t")
        for i in range(4)
    ]
    kept, delete_ids = prune_ids(uploads, 2)
    assert [item.content_id for item in kept] == ["MY_F0002", "MY_F0003"]
    assert delete_ids == ["MY_F0000", "MY_F0001"]
    assert "USER_PHOTO" not in delete_ids
    same, nothing = prune_ids(uploads[:2], 10)
    assert nothing == []
    assert len(same) == 2


@pytest.mark.asyncio
async def test_sync_uploads_oldest_first_selects_newest_and_prunes_only_ours():
    ids = [
        "1000000000003-cccccccccccc",
        "1000000000002-bbbbbbbbbbbb",
        "1000000000001-aaaaaaaaaaaa",
    ]
    worker = FakeWorker([image(item) for item in ids])
    tv = FakeTv()
    state = State(
        uploads=[Upload(f"100000000009{i}-{'d' * 12}", f"OLD_{i}", "t") for i in range(3)],
        backoff_seconds=480,
        next_attempt_at="2020-01-01T00:00:00+00:00",
    )
    now = datetime(2026, 12, 6, tzinfo=timezone.utc)
    result = await sync_once(
        state=state,
        worker=worker,
        tv=tv,
        now=now,
        keep_last=2,
        backoff_initial=120,
        backoff_max=900,
    )
    assert worker.downloads == list(reversed(ids))
    assert tv.selected == ["MY_F0003"]
    assert set(tv.calls) <= {"enter", "upload", "select", "delete", "exit"}
    assert "OLD_0" in tv.deleted
    assert "USER_PHOTO" not in tv.deleted
    assert all(item.content_id not in tv.deleted for item in result.uploads)
    assert len(result.uploads) == 2
    assert result.next_attempt_at is None
    assert result.backoff_seconds == 120


@pytest.mark.asyncio
async def test_pinned_image_is_sent_again_and_then_unpinned():
    image_id = "1000000000001-aaaaaaaaaaaa"
    worker = FakeWorker([image(image_id, pinned=True)])
    tv = FakeTv()
    state = State(uploads=[Upload(image_id, "MY_OLD", "t")])
    result = await sync_once(
        state=state,
        worker=worker,
        tv=tv,
        now=datetime(2026, 12, 6, tzinfo=timezone.utc),
        keep_last=10,
        backoff_initial=120,
        backoff_max=900,
    )
    assert worker.downloads == [image_id]
    assert worker.unpinned == [image_id]
    assert tv.selected == ["MY_F0001"]
    assert [item.content_id for item in result.uploads] == ["MY_OLD", "MY_F0001"]


@pytest.mark.asyncio
async def test_known_unpinned_images_do_not_touch_the_tv():
    image_id = "1000000000001-aaaaaaaaaaaa"
    worker = FakeWorker([image(image_id)])
    tv = FakeTv()
    state = State(uploads=[Upload(image_id, "MY_F0001", "t")])
    await sync_once(
        state=state,
        worker=worker,
        tv=tv,
        now=datetime(2026, 12, 6, tzinfo=timezone.utc),
        keep_last=10,
        backoff_initial=120,
        backoff_max=900,
    )
    assert tv.entered == 0
    assert worker.downloads == []


@pytest.mark.asyncio
async def test_tv_down_backs_off_and_a_later_call_stays_quiet():
    worker = FakeWorker([image("1000000000001-aaaaaaaaaaaa")])
    tv = FakeTv(fail_on_enter=True)
    now = datetime(2026, 12, 6, tzinfo=timezone.utc)
    state = await sync_once(
        state=State(),
        worker=worker,
        tv=tv,
        now=now,
        keep_last=10,
        backoff_initial=120,
        backoff_max=900,
    )
    assert tv.entered == 1
    assert state.uploads == []
    assert state.backoff_seconds == 240
    assert state.next_attempt_at == (now + timedelta(seconds=120)).isoformat()

    quiet = FakeTv()
    again = await sync_once(
        state=state,
        worker=worker,
        tv=quiet,
        now=now + timedelta(seconds=30),
        keep_last=10,
        backoff_initial=120,
        backoff_max=900,
    )
    assert quiet.entered == 0
    assert again.uploads == []


@pytest.mark.asyncio
async def test_partial_upload_is_kept_when_the_tv_drops():
    worker = FakeWorker(
        [image("1000000000002-bbbbbbbbbbbb"), image("1000000000001-aaaaaaaaaaaa")]
    )
    tv = FakeTv(fail_upload_after=1)
    state = await sync_once(
        state=State(),
        worker=worker,
        tv=tv,
        now=datetime(2026, 12, 6, tzinfo=timezone.utc),
        keep_last=10,
        backoff_initial=120,
        backoff_max=900,
    )
    assert [item.image_id for item in state.uploads] == ["1000000000001-aaaaaaaaaaaa"]
    assert tv.selected == []
    assert state.next_attempt_at is not None


@pytest.mark.asyncio
async def test_worker_list_failure_does_not_open_the_tv():
    tv = FakeTv()
    state = await sync_once(
        state=State(backoff_seconds=120),
        worker=FakeWorker([], fail_list=True),
        tv=tv,
        now=datetime(2026, 12, 6, tzinfo=timezone.utc),
        keep_last=10,
        backoff_initial=120,
        backoff_max=900,
    )
    assert tv.entered == 0
    assert state.next_attempt_at is not None


def test_backoff_doubles_and_caps():
    now = datetime(2026, 12, 6, tzinfo=timezone.utc)
    state = apply_backoff(State(backoff_seconds=600), now=now, maximum=900)
    assert state.backoff_seconds == 900
    assert state.next_attempt_at == (now + timedelta(seconds=600)).isoformat()
