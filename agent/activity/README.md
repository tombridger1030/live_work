# TallyActivity

A small background app that records what is in front of the Mac as raw facts.
It samples every 2 seconds and whenever the foreground app changes, and appends
one JSON line per sample to a local spool. Nothing leaves the Mac. It is a
separate app from `Tally.app`, so rebuilding the menu bar never resets its
permissions, and a collector crash cannot freeze the timer.

## Files

All under `~/Library/Application Support/Tally/`, or under `$TALLY_ACTIVITY_DIR`
when that is set:

- `activity-spool/YYYY-MM-DD.jsonl` holds one line per sample. The day is the
  Mac's local date and `ts` is UTC. Lines are buffered and appended every 10
  seconds, on sleep, and on SIGTERM or SIGINT. The folder is `0700` and the
  files are `0600`.
- `activity-collector-status.json` holds `axTrusted`, `inputListenTrusted` and
  `updatedAt`. It is rewritten only when a permission changes.

## Line schema (`schemaVersion: 1`)

Every key is on every line. `null` means the Mac could not tell, never zero.
`lib/activity-spool.ts` holds the parser (`parseSpoolLine`) that readers use.

| Key | Value |
| :--- | :--- |
| `schemaVersion` | `1` |
| `ts` | UTC ISO-8601 with milliseconds, unique per line |
| `appBundleId`, `appName` | foreground app, or null |
| `windowTitle` | focused window title, or null without Accessibility or when redacted |
| `focusedRole` | AX role of the focused element, such as `AXTextArea`, or null |
| `browserUrl` | Aside, Ardia, Chrome or Safari only, from `AXDocument` or the focused web area's `AXURL`, or null |
| `keyIdleSec`, `mouseIdleSec`, `scrollIdleSec` | seconds since the last such event, to 0.1 s |
| `audioPlaying` | the default output device is running for any process |
| `keysCount`, `backspacesCount`, `clicksCount`, `scrollsCount` | events since the previous line, or all null |
| `redacted` | true when a privacy rule removed the title and URL |

Counts are null unless Input Monitoring is granted and the listen-only event
tap covered the whole interval since the previous line. The first line after a
start, and every `--once` line, is therefore null. `keysCount` counts key-down
events including repeats and backspaces. `backspacesCount` is the part of it
that was the delete key. `scrollsCount` counts scroll events, not gestures.
The collector never records which other key was pressed and never reads the
value of a text field.

A line is redacted, with `windowTitle` and `browserUrl` set to null, when the
foreground app is 1Password, Keychain Access, Passwords or Bitwarden, when the
window title contains "Incognito" or "Private Browsing", or when the focused
element is an `AXSecureTextField`.

## Build and run

```sh
BUILD_ONLY=1 ./agent/activity/install.sh   # build ~/Applications/TallyActivity.app only
./agent/activity/install.sh                # build and load LaunchAgent com.tombridger.tally-activity
~/Applications/TallyActivity.app/Contents/MacOS/TallyActivity --once
```

`--once` takes one sample, appends it, writes the status file, prints the line
and exits. `--render-observation` is a test hook. It reads one synthetic
observation as JSON on stdin and prints the line the privacy rules produce.

## Permissions

The collector runs without any grant and logs the app, idle times and audio.
Two grants add more, both in System Settings > Privacy & Security:

- **Accessibility** adds `windowTitle`, `focusedRole` and `browserUrl`.
- **Input Monitoring** adds the four counts.

On launch the app asks macOS for both, which is what puts it in both lists.
If it is missing from one, press + in that list and pick
`~/Applications/TallyActivity.app` (Command+Shift+G types the path).

Grant them to `TallyActivity.app` itself. A binary started from a terminal
inherits the terminal's grants instead, so test real permission state by
launching the app (`open -g ~/Applications/TallyActivity.app`). Changes take
effect on the next sample, with no restart.

macOS ties a grant to the app's code signature. The default ad-hoc signature
(`codesign --sign -`) changes on every rebuild, so a rebuild can drop the
grants. `install.sh` therefore rebuilds the app only when `TallyActivity.swift`
changes (`FORCE_REBUILD=1` overrides). To keep grants across rebuilds too, create a self-signed code-signing certificate in Keychain
Access and build with `TALLY_CODESIGN_IDENTITY="<certificate name>"`.

## Ingest into `activity.db`

`agent/activity/ingest.ts` is the only writer to `activity.db`, next to the
spool. The installer bundles it into `~/.config/work-live/activity-ingest.js`
and runs it every 5 minutes as LaunchAgent `com.tombridger.tally-activity-ingest`,
logging one JSON summary of counts per run to `activity-ingest.log`. Each run
is one pass:

- Spool lines after each file's saved byte offset, up to the last complete
  line. A line cut off mid-write waits for the next run. Lines that fail
  `parseSpoolLine` are counted as rejected and skipped.
- Browser visits newer than each profile's saved visit id, from temp copies of
  the Aside, Ardia and Chrome profile `History` files and Safari's `History.db`.
  Visits synced from another device are left out. A profile that cannot be read
  is listed under `skipped` and retried next run.
- One `git_pulses` row per repo in `~/Developer/*` (or the colon-separated
  folders in `TALLY_GIT_ROOTS`) whose branch, head, status, or a dirty file's
  modification time changed since its last pulse. Git runs with
  `--no-optional-locks`, so it never takes the index lock from you.

- YouTube videos, described below.

Each source writes its rows and its cursor in one transaction, so running it
twice, or after a crash, adds no duplicates.

### YouTube videos

`agent/activity/youtube.ts` keeps one `youtube_videos` row per video ID seen
in a `youtube.com/watch?v=`, `youtu.be/`, `/shorts/` or `music.youtube.com`
URL, in a visit or a sample, after each table's rowid cursor. For videos seen
in the last 14 days it then:

- Fetches YouTube's public oEmbed (`https://www.youtube.com/oembed?url=<watch
  URL>&format=json`, no key, only the watch URL sent) for the title and channel.
  At most 30 a run, 5 at a time, 5 seconds each. A refusal (private, removed)
  counts a try; after 3 the video is tagged from its history page title. An
  unreachable YouTube stops the step until the next run without counting a try.
- Asks the local Ollama model (`lib/ollama.ts`: `TALLY_OLLAMA`,
  `TALLY_PLAN_MODEL`, else the first installed model) for one kind per video
  from title and channel: `music`, `learning`, `work`, `entertainment` or
  `other`. At most 30 a run within 90 seconds. With no model the videos stay
  untagged until one is available. YouTube Music videos are `music` without
  asking.

The model's tag (`model_kind`) and the owner's correction (`owner_kind`) are
separate columns, so a correction is never overwritten. The kind used is the
owner's, else `music` for YouTube Music, else the model's.

Watching and listening come from `attributeYoutube` (`lib/youtube.ts`). A
video page in front is watching, while audio plays or input came in the last
two minutes. Audio while YouTube is not in front is listening to the video
opened most recently within that audio run or up to five minutes before it
began; a later video in the run takes over, and silence under two minutes
does not end the run. With no such video it is other audio, not YouTube. A
browser sample without a URL whose title ends in ` - YouTube` is matched to
the history's page titles. With several YouTube tabs open, or another audio
source starting right after a video, this can name the wrong video.

```sh
bun agent/activity/ingest.ts --db /tmp/activity-test.db --spool <dir> --once
```

`--db` and `--spool` default to `activity.db` and `activity-spool/` under the
folder above. Every run is one pass; `--once` is accepted to match the
collector. Reading Safari's history from launchd needs Full Disk Access for the
`bun` binary. Without it Safari shows up under `skipped` and the other browsers
still ingest.

Open the database read-only to query it:

```ts
import { Database } from "bun:sqlite";
const db = new Database(activityPaths().db, { readonly: true });
db.query("SELECT * FROM window_samples WHERE day = ? ORDER BY ts").all("2026-12-03");
```

`lib/activity-schema.ts` holds the tables, `openActivityDb` (which creates them),
and a zod validator per table for rows read back out. The schema is at
`user_version` 2. Opening an older file adds the missing tables in one
transaction and keeps every row; a newer file is refused. The installed ingest
bundle must be rebuilt (`./agent/activity/install.sh`) before anything opens
the database with newer code, or the old bundle refuses the upgraded file.

Correct a video's kind, then score the model against your corrections:

```sh
bun scripts/activity-cases.ts kind <video-id|youtube-url> <music|learning|work|entertainment|other>
bun scripts/activity-cases.ts eval
```

`inspect` shows each case's videos with title, channel and kind.

## Daily digest on `/plan`

After the local pass, each run sends a privacy-safe summary of today to the
Tally origin in `TALLY_BASE_URL` (set it when running `install.sh` and the
installer writes it into the LaunchAgent). It also resends yesterday until one
copy sent after midnight has landed. Unset, nothing leaves the Mac.

The run reads that day's webcam check-ins from `GET /api/plan?presence=DAY`,
builds `buildActivityDigest` (`lib/activity-digest.ts`) from a read-only
connection, and sends it with `PUT /api/plan/activity`, both with the app token
from `TALLY_APP_TOKEN` or `~/.config/work-live/app-token`. The digest holds app
names, hostnames, repo and branch names, counts, minutes of the day, and
YouTube minutes watching and listening per kind (plus untagged). Raw URLs,
paths, titles, channels, video IDs and search queries stay in `activity.db`; the server refuses
any digest carrying a URL. An unreachable server is logged under `digest` and
retried next run, and local capture carries on.

## Day notes as case labels

Notes written during the day (the menu bar's Note panel, ⌥⌘N, or the Notes
list on `/plan`) that carry a tag become owner labels for the case review.
After the digest, each run reads the last 14 days of notes from
`GET /api/plan?notesSince=DAY` with the app token and mirrors them into
`case_labels`, logged under `notes`:

| Note tag | Case label |
| :--- | :--- |
| `work` | `other_work` |
| `research` | `research` |
| `paper` | `paper_writing` |
| `phone` | `phone_drift` |
| `break` | `break` |
| `drift` | `drift` |

A note can't say whether work was the bottleneck, so `work` is `other_work`.
`phone` is `phone_drift` because phone work meant as work gets the `work` tag.
Untagged notes, including the Done/Next "what got done?" line, are not labels.
The mapping is `NOTE_TAG_LABELS` in `lib/activity-cases.ts`.

Mirrored rows have ids `note:<note id>`, apart from the CLI's
`<day>/<from>-<to>`, so labels made with `activity-cases.ts label` are never
changed. A new or edited note upserts its row, with the edit time as
`created_at` so the newer label wins a tie. A deleted or untagged note loses its
row. Notes older than 14 days keep the row they last had. A run that can't
reach the server, or gets a reply that doesn't parse, changes nothing.
