#!/bin/zsh
# Records the day's timelapse. This job always runs, but the camera is only used from
# the first check-in of the day that sees the owner until they press End or midnight.
# Then it makes the film and opens it. Frames stay on this
# Mac; the film maker drops the time nobody was at the desk.
#
# imagesnap runs directly from zsh on purpose: under launchd the camera permission
# belongs to this chain, and a bun parent is denied (see agent/run-capture.sh).

set -u
FRAME_SECONDS=10
# Reading the switch costs a request, so it's checked less often than frames are taken.
IDLE_CHECK_SECONDS=20
RUNNING_CHECK_EVERY_FRAMES=6
BASE="${TALLY_BASE_URL:-https://tally-focus.vercel.app}"
CONFIG="$HOME/.config/work-live"
FILM="$HOME/Applications/Tally.app/Contents/MacOS/tally-film"
CAMERA="$(/usr/bin/awk -F= '/WORK_LIVE_CAMERA_NAME=/{print $2}' "$CONFIG/env" | /usr/bin/tr -d "\"'")"
ROOT="$HOME/Library/Application Support/Tally/frames"

call() {
  /usr/bin/curl -s -m 10 -H "Authorization: Bearer $(/bin/cat "$CONFIG/app-token")" "$@"
}

# Sets running and confirmed. A failed read keeps the last answer, so a dropped
# connection doesn't cut a film short.
read_switch() {
  local body
  body="$(call "$BASE/api/plan/timelapse")" || return
  case "$body" in
    *'"running":true'*) running=1 ;;
    *'"running":false'*) running=0 ;;
    *) return ;;
  esac
  case "$body" in
    *'"confirmed":true'*) confirmed=1 ;;
    *) confirmed=0 ;;
  esac
}

notify() {
  /usr/bin/osascript -e "display notification \"$1\" with title \"Tally timelapse\"" >/dev/null 2>&1
}

# Named by the day recorded, because at midnight "today" is already the next day.
make_film() {
  local out
  if out="$("$FILM" export "$run_day" 16:9 2>/dev/null)" && [ "$out" != "" ]; then
    /usr/bin/open "$out"
    "$FILM" export "$run_day" 9:16 >/dev/null 2>&1
  else
    notify "No film today: no frames were taken. Is your camera plugged in?"
  fi
}

# imagesnap quietly falls back to another camera when the named one is missing, which
# would film from the wrong place. Without the owner's camera, take nothing and never
# confirm, so the button keeps saying it's waiting.
camera_connected() {
  /opt/homebrew/bin/imagesnap -l 2>/dev/null | /usr/bin/grep -qF "$CAMERA"
}

running=0
confirmed=0
was_running=0
run_day=""
frames_since_check=$RUNNING_CHECK_EVERY_FRAMES

while true; do
  if (( frames_since_check >= RUNNING_CHECK_EVERY_FRAMES )); then
    read_switch
    frames_since_check=0
  fi

  if (( was_running && !running )); then
    make_film
  fi
  was_running=$running

  if (( !running )); then
    /bin/sleep $IDLE_CHECK_SECONDS
    frames_since_check=$RUNNING_CHECK_EVERY_FRAMES
    continue
  fi

  started=$(/bin/date +%s)
  run_day=$(/bin/date +%F)
  folder="$ROOT/$run_day"
  /bin/mkdir -p "$folder"
  # alarm kills a wedged camera so one stuck grab can't stop every later frame.
  if camera_connected && /usr/bin/perl -e 'alarm shift; exec @ARGV' 8 /opt/homebrew/bin/imagesnap -q -d "$CAMERA" -w 1 "$folder/$started.jpg" >/dev/null 2>&1; then
    if (( !confirmed )); then
      call -X POST -H 'content-type: application/json' -d '{"action":"confirm"}' "$BASE/api/plan/timelapse" >/dev/null && confirmed=1
    fi
  else
    /bin/rm -f "${folder:?}/${started:?}.jpg"
  fi
  frames_since_check=$(( frames_since_check + 1 ))
  elapsed=$(( $(/bin/date +%s) - started ))
  (( elapsed < FRAME_SECONDS )) && /bin/sleep $(( FRAME_SECONDS - elapsed ))
done
