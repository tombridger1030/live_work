#!/bin/zsh
# Records the day's timelapse while the Start timelapse button on Tally says so. This
# job always runs, but the camera is only used between Start and Stop. On Stop, or at
# midnight if nobody pressed it, it makes the film and opens it. Frames stay on this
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

make_film() {
  local out
  out="$("$FILM" export today 16:9 2>/dev/null)" && /usr/bin/open "$out"
  "$FILM" export today 9:16 >/dev/null 2>&1
}

running=0
confirmed=0
was_running=0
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
  folder="$ROOT/$(/bin/date +%F)"
  /bin/mkdir -p "$folder"
  # alarm kills a wedged camera so one stuck grab can't stop every later frame.
  if /usr/bin/perl -e 'alarm shift; exec @ARGV' 8 /opt/homebrew/bin/imagesnap -q ${CAMERA:+-d "$CAMERA"} -w 1 "$folder/$started.jpg" >/dev/null 2>&1; then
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
