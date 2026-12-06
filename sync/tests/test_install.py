import subprocess
from pathlib import Path


def test_install_script_parses():
    script = Path(__file__).resolve().parents[1] / "install.sh"
    subprocess.run(["sh", "-n", str(script)], check=True)
    assert script.stat().st_mode & 0o111
    text = script.read_text()
    assert 'pip" install --force-reinstall --no-deps "$ROOT"' in text
