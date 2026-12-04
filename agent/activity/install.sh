#!/bin/zsh
# Builds TallyActivity into ~/Applications and starts it at login, and bundles
# ingest.ts into ~/.config/work-live and runs it every 5 minutes.
# Run again after changing TallyActivity.swift or the ingest code. BUILD_ONLY=1
# builds both and starts neither.
# TALLY_CODESIGN_IDENTITY names a stable signing identity; ad-hoc signing is the default.
set -euo pipefail

HERE="${0:A:h}"
APP="$HOME/Applications/TallyActivity.app"
LABEL="com.tombridger.tally-activity"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Application Support/Tally/activity-collector.log"
BUN="${BUN:-$HOME/.bun/bin/bun}"
# Outside the repo, as in agent/install.sh: launchd jobs cannot read TCC-protected folders.
INGEST_DIR="$HOME/.config/work-live"
INGEST_JS="$INGEST_DIR/activity-ingest.js"
INGEST_LABEL="com.tombridger.tally-activity-ingest"
INGEST_PLIST="$HOME/Library/LaunchAgents/$INGEST_LABEL.plist"
INGEST_LOG="$HOME/Library/Application Support/Tally/activity-ingest.log"

# Rebuild only when the source changes: every ad-hoc re-sign gives the app a new
# identity, and macOS then silently drops its Accessibility and Input Monitoring grants.
SOURCE_HASH="$(/usr/bin/shasum -a 256 "$HERE/TallyActivity.swift" | /usr/bin/cut -d' ' -f1)"
STAMP="$APP/Contents/Resources/source.sha256"
if [ "${FORCE_REBUILD:-0}" = "1" ] || [ "$(/bin/cat "$STAMP" 2>/dev/null)" != "$SOURCE_HASH" ]; then
  mkdir -p "$APP/Contents/MacOS"
  swiftc -O -framework AppKit -framework CoreAudio "$HERE/TallyActivity.swift" -o "$APP/Contents/MacOS/TallyActivity"
  cat > "$APP/Contents/Info.plist" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>$LABEL</string>
    <key>CFBundleName</key><string>TallyActivity</string>
    <key>CFBundleExecutable</key><string>TallyActivity</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
</dict></plist>
PLIST_EOF
  mkdir -p "$APP/Contents/Resources"
  echo "$SOURCE_HASH" > "$STAMP"
  codesign --force --sign "${TALLY_CODESIGN_IDENTITY:--}" "$APP"
  echo "Rebuilt TallyActivity.app: grant Accessibility and Input Monitoring again if macOS asks."
fi
mkdir -p "$INGEST_DIR"
chmod 700 "$INGEST_DIR"
# One file with lib/ and zod inlined, so it runs without the repo.
"$BUN" build "$HERE/ingest.ts" --target=bun --outfile "$INGEST_JS" >/dev/null
[ "${BUILD_ONLY:-0}" = "1" ] && exit 0

load_agent() {
  launchctl bootout "gui/$(id -u)/$1" 2>/dev/null || true
  # bootout returns before the job is gone; starting it again too soon fails with "5: Input/output error".
  for _ in {1..50}; do launchctl print "gui/$(id -u)/$1" >/dev/null 2>&1 || break; sleep 0.2; done
  launchctl bootstrap "gui/$(id -u)" "$2"
}

mkdir -p "${LOG:h}"
cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$APP/Contents/MacOS/TallyActivity</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
PLIST_EOF
load_agent "$LABEL" "$PLIST"

# Every 5 minutes by wall clock; calendar intervals coalesce runs missed during sleep.
MINUTES=""
for minute in {0..55..5}; do MINUTES+="    <dict><key>Minute</key><integer>$minute</integer></dict>"$'\n'; done
# TALLY_BASE_URL is the Tally origin that serves /plan; each run sends it the day's digest. Unset, nothing leaves the Mac.
SYNC_ENV=""
[ -n "${TALLY_BASE_URL:-}" ] && SYNC_ENV="  <key>EnvironmentVariables</key><dict><key>TALLY_BASE_URL</key><string>$TALLY_BASE_URL</string></dict>"
cat > "$INGEST_PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$INGEST_LABEL</string>
  <key>ProgramArguments</key><array><string>$BUN</string><string>$INGEST_JS</string></array>
$SYNC_ENV
  <key>RunAtLoad</key><true/>
  <key>StartCalendarInterval</key><array>
$MINUTES  </array>
  <key>StandardOutPath</key><string>$INGEST_LOG</string>
  <key>StandardErrorPath</key><string>$INGEST_LOG</string>
</dict></plist>
PLIST_EOF
load_agent "$INGEST_LABEL" "$INGEST_PLIST"
