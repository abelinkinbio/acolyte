#!/bin/sh
# Install the frame-art LaunchAgent for the current user. No sudo.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
DEST="$HOME/frame-tv"
PLIST_DEST="$HOME/Library/LaunchAgents/local.frame-art.plist"
CONFIG="$DEST/config.json"

if ! command -v python3.13 >/dev/null 2>&1; then
  echo "python3.13 is required. On the Mac: brew install python@3.13" >&2
  exit 1
fi

mkdir -p "$DEST/logs" "$HOME/Library/LaunchAgents"
python3.13 -m venv "$DEST/venv"
"$DEST/venv/bin/pip" install --upgrade pip
"$DEST/venv/bin/pip" install "$ROOT"
# Same version is "already satisfied", which would leave a pulled client fix
# out of the venv. Reinstall this package only; leave dependencies alone.
"$DEST/venv/bin/pip" install --force-reinstall --no-deps "$ROOT"

if [ ! -f "$CONFIG" ]; then
  cp "$ROOT/config.example.json" "$CONFIG"
fi
chmod 600 "$CONFIG"

sed "s|__HOME__|$HOME|g" "$ROOT/launchd/local.frame-art.plist" > "$PLIST_DEST"

if grep -q REPLACE_ME "$CONFIG"; then
  echo "Edit $CONFIG (mode 0600) and replace both REPLACE_ME values, then re-run install.sh."
  exit 0
fi

USER_ID=$(id -u)
launchctl bootout "gui/${USER_ID}/local.frame-art" 2>/dev/null || true
launchctl bootstrap "gui/${USER_ID}" "$PLIST_DEST"
echo "LaunchAgent local.frame-art is loaded. Log: $DEST/logs/frame-art.log"
