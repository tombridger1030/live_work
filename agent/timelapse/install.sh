#!/bin/zsh
# Starts the timelapse: a frame every 10 seconds, and a film every night at 00:30
# (and at login, for any night the Mac was asleep). Frames stay on this Mac; each
# day's film is also uploaded to Tally, privately, to watch there. Run the menu bar's
# install.sh first, since that builds the film maker into Tally.app.
set -euo pipefail

HERE="${0:A:h}"
FILM="$HOME/Applications/Tally.app/Contents/MacOS/tally-film"
CAPTURE_DIR="$HOME/.config/work-live"
AGENTS="$HOME/Library/LaunchAgents"
CAPTURE_LABEL="com.tombridger.tally-timelapse"
FILM_LABEL="com.tombridger.tally-film"

/bin/cp "$HERE/capture.sh" "$CAPTURE_DIR/timelapse-capture.sh"
/bin/chmod 700 "$CAPTURE_DIR/timelapse-capture.sh"

cat > "$AGENTS/$CAPTURE_LABEL.plist" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$CAPTURE_LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/zsh</string><string>$CAPTURE_DIR/timelapse-capture.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
PLIST_EOF

cat > "$AGENTS/$FILM_LABEL.plist" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$FILM_LABEL</string>
  <key>ProgramArguments</key><array><string>$FILM</string><string>build</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>0</integer><key>Minute</key><integer>30</integer></dict>
</dict></plist>
PLIST_EOF

for label in "$CAPTURE_LABEL" "$FILM_LABEL"; do
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  # bootout returns before the job is gone; starting it again too soon fails with "5: Input/output error".
  for _ in {1..50}; do launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 || break; sleep 0.2; done
  launchctl bootstrap "gui/$(id -u)" "$AGENTS/$label.plist"
done
echo "Timelapse started. Frames: ~/Library/Application Support/Tally/frames  Films: ~/Movies/Tally"
