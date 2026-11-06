#!/bin/zsh
# Builds Tally's menu bar app into ~/Applications and starts it at login.
# Run again after changing TallyMenuBar.swift. BUILD_ONLY=1 skips starting it.
set -euo pipefail

HERE="${0:A:h}"
APP="$HOME/Applications/Tally.app"
LABEL="com.tombridger.tally-menubar"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

mkdir -p "$APP/Contents/MacOS"
swiftc -O -framework AppKit -framework Carbon "$HERE/TallyMenuBar.swift" -o "$APP/Contents/MacOS/Tally"
swiftc -O -framework AppKit -framework AVFoundation "$HERE/../timelapse/TallyFilm.swift" -o "$APP/Contents/MacOS/tally-film"
cat > "$APP/Contents/Info.plist" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$LABEL</string>
  <key>CFBundleName</key><string>Tally</string>
  <key>CFBundleExecutable</key><string>Tally</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST_EOF
codesign --force --sign - "$APP"
[ "${BUILD_ONLY:-0}" = "1" ] && exit 0

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$APP/Contents/MacOS/Tally</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
PLIST_EOF
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# bootout returns before the job is gone; starting it again too soon fails with "5: Input/output error".
for _ in {1..50}; do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 0.2; done
launchctl bootstrap "gui/$(id -u)" "$PLIST"
