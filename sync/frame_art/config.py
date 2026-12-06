from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class Config:
    worker_url: str
    access_client_id: str
    access_client_secret: str
    tv_host: str
    tv_port: int
    poll_seconds: int
    keep_last: int
    backoff_max_seconds: int
    state_path: Path
    log_path: Path
    tv_timeout_seconds: float = 20
    matte: str = "none"

    def __repr__(self) -> str:
        return (
            f"Config(worker_url={self.worker_url!r}, tv_host={self.tv_host!r}, "
            f"tv_port={self.tv_port}, keep_last={self.keep_last}, "
            f"poll_seconds={self.poll_seconds})"
        )


def _required_string(data: dict[str, object], key: str) -> str:
    value = data.get(key)
    if not isinstance(value, str) or not value.strip() or value.startswith("REPLACE_"):
        raise ConfigError(f"{key} must be set in the config file")
    return value.strip()


def _int(data: dict[str, object], key: str, default: int, minimum: int) -> int:
    value = data.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ConfigError(f"{key} must be an integer >= {minimum}")
    return value


def load_config(path: Path) -> Config:
    if not path.is_file():
        raise ConfigError(f"config file not found: {path}")
    mode = path.stat().st_mode & 0o777
    if mode & 0o077:
        raise ConfigError(f"{path} is mode {mode:04o}; it must be 0600 because it holds the Access service token")
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ConfigError(f"config file is not valid json: {path}") from exc
    if not isinstance(parsed, dict):
        raise ConfigError("config file must be a JSON object")
    data = {str(key): value for key, value in parsed.items()}
    port = _int(data, "tv_port", 8002, 1)
    if port == 7678:
        raise ConfigError("tv_port 7678 is the remote-control API and is never used")
    worker_url = _required_string(data, "worker_url").rstrip("/")
    if not worker_url.startswith("https://"):
        raise ConfigError("worker_url must be https")
    if data.get("matte", "none") != "none":
        raise ConfigError("matte must be none; this job only uploads unmatted photos")
    state_raw = data.get("state_path", "~/frame-tv/state.json")
    log_raw = data.get("log_path", "~/frame-tv/logs/frame-art.log")
    if not isinstance(state_raw, str) or not isinstance(log_raw, str):
        raise ConfigError("state_path and log_path must be strings")
    return Config(
        worker_url=worker_url,
        access_client_id=_required_string(data, "access_client_id"),
        access_client_secret=_required_string(data, "access_client_secret"),
        tv_host=_required_string(data, "tv_host"),
        tv_port=port,
        poll_seconds=_int(data, "poll_seconds", 120, 30),
        keep_last=_int(data, "keep_last", 10, 1),
        backoff_max_seconds=_int(data, "backoff_max_seconds", 900, 30),
        state_path=Path(state_raw).expanduser(),
        log_path=Path(log_raw).expanduser(),
        tv_timeout_seconds=float(_int(data, "tv_timeout_seconds", 20, 5)),
        matte="none",
    )


def example_config() -> dict[str, object]:
    return {
        "worker_url": "https://frame-art.example.com",
        "access_client_id": "REPLACE_ME",
        "access_client_secret": "REPLACE_ME",
        "tv_host": "192.168.1.90",
        "tv_port": 8002,
        "poll_seconds": 120,
        "keep_last": 10,
        "backoff_max_seconds": 900,
        "tv_timeout_seconds": 20,
        "state_path": "~/frame-tv/state.json",
        "log_path": "~/frame-tv/logs/frame-art.log",
    }
