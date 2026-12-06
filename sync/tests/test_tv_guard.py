from pathlib import Path


def test_tv_adapter_stays_on_the_art_channel():
    source = Path(__file__).resolve().parents[1].joinpath("frame_art", "tv.py").read_text(encoding="utf-8")
    assert "SamsungTVArt(" in source
    assert "port=self.port" in source
    assert 'matte="none"' in source
    assert 'portrait_matte="none"' in source
    assert "file_type=\"JPEG\"" in source
    assert "select_image" in source
    assert "show=True" in source
    assert "delete_list" in source
    assert "set_artmode" not in source
    assert "send_key" not in source
    assert "KEY_" not in source
    assert "7678" in source
    for line in source.splitlines():
        if "7678" in line:
            assert "never" in line
