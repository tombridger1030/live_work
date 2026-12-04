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

Grant them to `TallyActivity.app` itself. A binary started from a terminal
inherits the terminal's grants instead, so test real permission state by
launching the app (`open -g ~/Applications/TallyActivity.app`). Changes take
effect on the next sample, with no restart.

macOS ties a grant to the app's code signature. The default ad-hoc signature
(`codesign --sign -`) changes on every rebuild, so a rebuild can drop the
grants. To keep them, create a self-signed code-signing certificate in Keychain
Access and build with `TALLY_CODESIGN_IDENTITY="<certificate name>"`.
