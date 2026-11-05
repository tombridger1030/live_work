#!/bin/zsh
# Starts the job that turns evening voice notes into text on this Mac, now and at login.
set -euo pipefail

HERE="${0:A:h}"
CONFIG="$HOME/.config/work-live"
LABEL="com.tombridger.tally-voice"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

/bin/cp "$HERE/worker.py" "$CONFIG/voice-worker.py"
/bin/chmod 700 "$CONFIG/voice-worker.py"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/usr/bin/python3</string><string>$CONFIG/voice-worker.py</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/tally-voice.log</string>
  <key>StandardErrorPath</key><string>/tmp/tally-voice.log</string>
</dict></plist>
PLIST_EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Voice notes are running on this Mac."
