from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import logging
import re
from typing import Protocol

from frame_art.state import State, Upload

log = logging.getLogger("frame_art.sync")

IMAGE_ID = re.compile(r"^[0-9]{13}-[a-f0-9]{12}$")
CONTENT_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class TvUnavailable(Exception):
    """The Frame's art channel could not be used. Power and Art Mode are left alone."""


class WorkerError(Exception):
    pass


@dataclass(frozen=True)
class WorkerImage:
    id: str
    pinned: bool
    created_at: str


class FrameWorker(Protocol):
    async def list_images(self) -> list[WorkerImage]: ...

    async def download(self, image_id: str) -> bytes: ...

    async def unpin(self, image_id: str) -> None: ...


class ArtTv(Protocol):
    async def __aenter__(self) -> ArtTv: ...

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> None: ...

    async def upload_jpeg(self, data: bytes) -> str: ...

    async def select_image(self, content_id: str) -> None: ...

    async def delete_own(self, content_ids: list[str]) -> None: ...


def choose_work(items: list[WorkerImage], state: State) -> list[WorkerImage]:
    """Newest-first items that are new to us, or pinned for another showing."""
    known = {item.image_id for item in state.uploads}
    chosen: list[WorkerImage] = []
    for item in items:
        if not IMAGE_ID.fullmatch(item.id):
            log.warning("skipping worker item with an unexpected id")
            continue
        if item.pinned or item.id not in known:
            chosen.append(item)
    return chosen


def prune_ids(uploads: list[Upload], keep_last: int) -> tuple[list[Upload], list[str]]:
    """Drop our oldest uploads beyond keep_last. Never invents ids we did not upload."""
    if keep_last < 1:
        raise ValueError("keep_last must be at least 1")
    if len(uploads) <= keep_last:
        return list(uploads), []
    drop = uploads[: len(uploads) - keep_last]
    keep = uploads[len(uploads) - keep_last :]
    content_ids = [item.content_id for item in drop if CONTENT_ID.fullmatch(item.content_id)]
    return list(keep), content_ids


def apply_backoff(state: State, *, now: datetime, maximum: int) -> State:
    wait = min(max(state.backoff_seconds, 1), maximum)
    state.next_attempt_at = (now + timedelta(seconds=wait)).isoformat()
    state.backoff_seconds = min(wait * 2, maximum)
    return state


def clear_backoff(state: State, initial: int) -> State:
    state.backoff_seconds = initial
    state.next_attempt_at = None
    return state


def seconds_until_next(state: State, poll_seconds: int, now: datetime) -> float:
    if state.next_attempt_at:
        try:
            nxt = datetime.fromisoformat(state.next_attempt_at)
        except ValueError:
            return float(poll_seconds)
        if nxt.tzinfo is None:
            nxt = nxt.replace(tzinfo=timezone.utc)
        remaining = (nxt - now).total_seconds()
        if remaining > 0:
            return remaining
    return float(poll_seconds)


def _backing_off(state: State, now: datetime) -> bool:
    if not state.next_attempt_at:
        return False
    try:
        nxt = datetime.fromisoformat(state.next_attempt_at)
    except ValueError:
        return False
    if nxt.tzinfo is None:
        nxt = nxt.replace(tzinfo=timezone.utc)
    return nxt > now


async def sync_once(
    *,
    state: State,
    worker: FrameWorker,
    tv: ArtTv,
    now: datetime,
    keep_last: int,
    backoff_initial: int,
    backoff_max: int,
    matte: str = "none",
) -> State:
    """Upload new or pinned art, show the newest, and delete only our extras.

    matte is accepted so callers record the intended matte; the TV adapter always sends none.
    """
    del matte
    if _backing_off(state, now):
        log.info("tv backoff until %s", state.next_attempt_at)
        return state
    try:
        items = await worker.list_images()
    except WorkerError as exc:
        log.warning("worker list failed: %s", exc)
        return apply_backoff(state, now=now, maximum=backoff_max)

    work = choose_work(items, state)
    needs_prune = len(state.uploads) > keep_last
    if not work and not needs_prune:
        return clear_backoff(state, backoff_initial)

    uploaded: list[tuple[WorkerImage, str]] = []
    try:
        async with tv:
            for item in reversed(work):
                data = await worker.download(item.id)
                content_id = await tv.upload_jpeg(data)
                if not CONTENT_ID.fullmatch(content_id):
                    raise TvUnavailable("tv returned an unexpected content id")
                state.uploads.append(
                    Upload(image_id=item.id, content_id=content_id, uploaded_at=now.isoformat())
                )
                uploaded.append((item, content_id))
            if uploaded:
                await tv.select_image(uploaded[-1][1])
            for item, _content_id in uploaded:
                if item.pinned:
                    await worker.unpin(item.id)
            kept, delete_ids = prune_ids(state.uploads, keep_last)
            if delete_ids:
                await tv.delete_own(delete_ids)
                state.uploads = kept
    except TvUnavailable as exc:
        log.warning("tv unavailable: %s", exc)
        return apply_backoff(state, now=now, maximum=backoff_max)
    except WorkerError as exc:
        log.warning("worker transfer failed: %s", exc)
        return apply_backoff(state, now=now, maximum=backoff_max)

    log.info("sync complete uploads=%s shown=%s", len(state.uploads), uploaded[-1][1] if uploaded else None)
    return clear_backoff(state, backoff_initial)
