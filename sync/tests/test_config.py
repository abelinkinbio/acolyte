import json
from pathlib import Path

import pytest

from frame_art.config import ConfigError, load_config


def write_config(path: Path, **overrides: object) -> None:
    data = {
        "worker_url": "https://frame.example",
        "access_client_id": "client-id",
        "access_client_secret": "client-secret-value",
        "tv_host": "192.168.1.90",
        "tv_port": 8002,
        "keep_last": 4,
    }
    data.update(overrides)
    path.write_text(json.dumps(data), encoding="utf-8")
    path.chmod(0o600)


def test_load_requires_mode_0600_and_redacts_the_secret(tmp_path: Path):
    path = tmp_path / "config.json"
    write_config(path)
    path.chmod(0o644)
    with pytest.raises(ConfigError, match="0600"):
        load_config(path)
    path.chmod(0o600)
    config = load_config(path)
    assert config.tv_host == "192.168.1.90"
    assert config.tv_port == 8002
    assert config.keep_last == 4
    assert config.poll_seconds == 120
    assert "client-secret-value" not in repr(config)


def test_rejects_placeholders_remote_port_and_http(tmp_path: Path):
    path = tmp_path / "config.json"
    write_config(path, access_client_secret="REPLACE_ME")
    with pytest.raises(ConfigError, match="access_client_secret"):
        load_config(path)
    write_config(path, tv_port=7678)
    with pytest.raises(ConfigError, match="7678"):
        load_config(path)
    write_config(path, worker_url="http://frame.example")
    with pytest.raises(ConfigError, match="https"):
        load_config(path)
