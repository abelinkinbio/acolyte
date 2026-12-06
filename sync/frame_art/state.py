from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path


class StateError(Exception):
    pass


@dataclass
class Upload:
    image_id: str
    content_id: str
    uploaded_at: str


@dataclass
class State:
    uploads: list[Upload] = field(default_factory=list)
    backoff_seconds: int = 120
    next_attempt_at: str | None = None

    def to_json(self) -> dict[str, object]:
        return {
            "uploads": [
                {
                    "image_id": item.image_id,
                    "content_id": item.content_id,
                    "uploaded_at": item.uploaded_at,
                }
                for item in self.uploads
            ],
            "backoff_seconds": self.backoff_seconds,
            "next_attempt_at": self.next_attempt_at,
        }


def empty_state(backoff_seconds: int) -> State:
    return State(backoff_seconds=backoff_seconds)


def load_state(path: Path, backoff_seconds: int) -> State:
    if not path.exists():
        return empty_state(backoff_seconds)
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise StateError(f"could not read state file {path}") from exc
    if not isinstance(parsed, dict):
        raise StateError(f"state file {path} is not an object; refusing to guess which TV uploads are ours")
    uploads_raw = parsed.get("uploads", [])
    if not isinstance(uploads_raw, list):
        raise StateError(f"state file {path} has an invalid uploads list")
    uploads: list[Upload] = []
    for item in uploads_raw:
        if not isinstance(item, dict):
            raise StateError(f"state file {path} has an invalid upload entry")
        image_id = item.get("image_id")
        content_id = item.get("content_id")
        uploaded_at = item.get("uploaded_at")
        if not all(isinstance(value, str) and value for value in (image_id, content_id, uploaded_at)):
            raise StateError(f"state file {path} has an invalid upload entry")
        uploads.append(Upload(image_id=image_id, content_id=content_id, uploaded_at=uploaded_at))
    backoff = parsed.get("backoff_seconds", backoff_seconds)
    if isinstance(backoff, bool) or not isinstance(backoff, int) or backoff < 1:
        raise StateError(f"state file {path} has an invalid backoff")
    nxt = parsed.get("next_attempt_at")
    if nxt is not None and not isinstance(nxt, str):
        raise StateError(f"state file {path} has an invalid next_attempt_at")
    return State(uploads=uploads, backoff_seconds=backoff, next_attempt_at=nxt)


def save_state(path: Path, state: State) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(state.to_json(), indent=2) + "\n"
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(payload, encoding="utf-8")
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)
    os.chmod(path, 0o600)
