import json
from pathlib import Path

import pytest

from frame_art.state import State, StateError, Upload, load_state, save_state


def test_round_trip_is_owner_only(tmp_path: Path):
    path = tmp_path / "state" / "state.json"
    state = State(uploads=[Upload("1000000000001-aaaaaaaaaaaa", "MY_F0001", "2026-12-06T00:00:00+00:00")])
    save_state(path, state)
    assert path.stat().st_mode & 0o777 == 0o600
    loaded = load_state(path, 120)
    assert loaded.uploads[0].content_id == "MY_F0001"


def test_missing_file_is_empty_and_corrupt_file_is_not_reset(tmp_path: Path):
    missing = tmp_path / "missing.json"
    assert load_state(missing, 90).backoff_seconds == 90
    broken = tmp_path / "broken.json"
    broken.write_text("{", encoding="utf-8")
    with pytest.raises(StateError):
        load_state(broken, 120)
    assert broken.read_text(encoding="utf-8") == "{"
    broken.write_text(json.dumps({"uploads": "nope"}), encoding="utf-8")
    with pytest.raises(StateError):
        load_state(broken, 120)
