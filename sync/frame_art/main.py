from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import logging
import os
from pathlib import Path
import sys

from frame_art.config import ConfigError, load_config
from frame_art.logging_setup import setup_logging
from frame_art.state import StateError, load_state, save_state
from frame_art.sync import seconds_until_next, sync_once
from frame_art.tv import SamsungFrameArt
from frame_art.worker import HttpWorker

log = logging.getLogger("frame_art")


async def serve(config_path: Path) -> None:
    config = load_config(config_path)
    setup_logging(config.log_path)
    log.info("frame-art sync started host=%s port=%s keep_last=%s", config.tv_host, config.tv_port, config.keep_last)
    worker = HttpWorker(config)
    while True:
        now = datetime.now(timezone.utc)
        try:
            state = load_state(config.state_path, config.poll_seconds)
            state = await sync_once(
                state=state,
                worker=worker,
                tv=SamsungFrameArt(config.tv_host, config.tv_port, config.tv_timeout_seconds),
                now=now,
                keep_last=config.keep_last,
                backoff_initial=config.poll_seconds,
                backoff_max=config.backoff_max_seconds,
            )
            save_state(config.state_path, state)
            delay = seconds_until_next(state, config.poll_seconds, datetime.now(timezone.utc))
        except StateError as exc:
            log.error("%s", exc)
            delay = float(config.poll_seconds)
        except Exception:
            log.exception("sync loop failed")
            delay = float(config.poll_seconds)
        await asyncio.sleep(delay)


def main() -> None:
    raw = os.environ.get("FRAME_ART_CONFIG", str(Path.home() / "frame-tv" / "config.json"))
    path = Path(raw).expanduser()
    try:
        load_config(path)
    except ConfigError as exc:
        print(f"frame-art: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
    asyncio.run(serve(path))
