#!/bin/zsh
# Keeps one camera frame every 10 seconds for the daily timelapse. Frames stay on
# this Mac. It runs whether or not a timer is running; the film maker later drops
# the time nobody was at the desk, using the 5-minute check-ins Tally already has.
#
# imagesnap runs directly from zsh on purpose: under launchd the camera permission
# belongs to this chain, and a bun parent is denied (see agent/run-capture.sh).

set -u
INTERVAL=10
CAMERA="$(/usr/bin/awk -F= '/WORK_LIVE_CAMERA_NAME=/{print $2}' "$HOME/.config/work-live/env" | /usr/bin/tr -d "\"'")"
ROOT="$HOME/Library/Application Support/Tally/frames"

while true; do
  started=$(/bin/date +%s)
  hour=$((10#$(/bin/date +%H)))
  # Same quiet hours as the check-ins: nothing between 1am and 8am.
  if (( hour < 1 || hour >= 8 )); then
    folder="$ROOT/$(/bin/date +%F)"
    /bin/mkdir -p "$folder"
    # alarm kills a wedged camera so one stuck grab can't stop every later frame.
    /usr/bin/perl -e 'alarm shift; exec @ARGV' 8 /opt/homebrew/bin/imagesnap -q ${CAMERA:+-d "$CAMERA"} -w 1 "$folder/$started.jpg" >/dev/null 2>&1 \
      || /bin/rm -f "${folder:?}/${started:?}.jpg"
  fi
  elapsed=$(( $(/bin/date +%s) - started ))
  (( elapsed < INTERVAL )) && /bin/sleep $(( INTERVAL - elapsed ))
done
