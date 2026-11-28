import type { ManualCounts } from "@/lib/ledger-fields";

export const postureValues = ["upright", "slouched", "unknown"] as const;
export type CaptureSource = "agent" | "browser" | "absent";
export type LivenessStatus = "fresh" | "weak" | "stale" | "not_checked";

export type Posture = (typeof postureValues)[number];

export type SnapshotStatus = "locked_in" | "present" | "away";
export type DisplayStatus = SnapshotStatus | "paused" | "no_recent_data";

/**
 * Whether any vision model actually examined the frame.
 *
 * `"unknown"` means every provider failed, so nothing looked: the headphone
 * answer on such a row is a placeholder, NOT an observation. Aggregates must skip
 * these rows rather than counting them as an explicit "no headphones", which is
 * how 415 frames came to assert something nobody saw.
 *
 * Absent on legacy rows and treated as `"ok"`, so no migration is required.
 */
export type VisionReadStatus = "ok" | "unknown";

export type Signals = {
  present: boolean;
  headphones: boolean;
  eyesOnScreen: boolean;
  posture: Posture;
  note: string;
  // Absent = "ok". Only set to "unknown" by the capture path when the whole
  // provider chain failed after local presence was already verified.
  visionRead?: VisionReadStatus;
};

export type ScoreResult = {
  score: number;
  status: SnapshotStatus;
};

export type SnapshotRow = Signals &
  ScoreResult & {
    id: string;
    capturedAt: string;
    thumbUrl: string;
    frameHash?: string | null; // perceptual dHash for near-duplicate runs; null on legacy rows
    captureSource?: CaptureSource | null;
    frameSignature?: string | null; // decoded-pixel signature for exact stale-frame detection
    proofSignature?: string | null;
    livenessStatus?: LivenessStatus | null;
    livenessScore?: number | null; // mean decoded-pixel delta between frame and proof frame
    humanVerified?: boolean; // true once a human correction is applied (parity with the Postgres human_verified column)
    // Which vision model answered this frame; null when none was reached. Recorded
    // so accuracy can be attributed per model, and so a fallback answer (first model
    // unsure or erroring) can be told apart from a first-choice one.
    visionModel?: string | null;
  };

export type CaptureFailureClass =
  | "status_unavailable"
  | "camera_unavailable"
  | "upload_failed"
  | "authentication_failed"
  | "storage_failed"
  | "provider_failed"
  | "mirror_failed"
  | "unknown";

/**
 * Durable health facts for the capture agent, separate from scored snapshots.
 * `lastAttemptAt` proves the scheduled loop is running; `lastImageAt` proves a
 * real image reached the server. An absent fallback updates only the former.
 */
export type CaptureHealth = {
  lastAttemptAt: string | null;
  lastImageAt: string | null;
  lastImageId: string | null;
  lastFailureAt: string | null;
  lastFailure: CaptureFailureClass | null;
  lastFailureMessage: string | null;
};

export type CaptureFreshnessReason =
  | "paused"
  | "quiet_hours"
  | "no_attempt"
  | "agent_stale"
  | "image_stale"
  | "camera_unavailable"
  | "upload_failed"
  | "storage_failed"
  | "provider_failed"
  | "unknown_failure";

/** The public, computed distinction between a recent attempt and a recent image. */
export type CaptureFreshness = {
  expected: boolean;
  stale: boolean;
  reason: CaptureFreshnessReason | null;
  attemptAgeMinutes: number | null;
  imageAgeMinutes: number | null;
};

// One logged human correction: which signal was overridden and the model->human
// value change. Mirrors the Postgres `feedback` table so the local store can power
// the same eval/regression export (humanVerifiedCases) offline.
export type FeedbackEntry = {
  id: string;
  snapshotId: string;
  field: string;
  oldValue: string;
  newValue: string;
  createdAt: string;
};

export type HourlyCheckin = {
  day: string;
  hour: number;
  avgScore: number;
  presentPct: number;
  headphonesPct: number; // over frames a model actually examined, not over every frame
  unknownFrames: number; // frames this hour no model examined; >0 means the hour is incomplete and may need Tom's correction
  verdict: string;
  critical: boolean; // human-confirmed: this hour went to the most critical task
};

export type DayHistory = {
  day: string; // local day (YYYY-MM-DD)
  avgScore: number; // mean of that day's hourly avg scores, 0-100
  presentPct: number; // mean of that day's hourly presence, 0-100
  hours: number; // number of hourly check-ins recorded that day
};

// Per-day nudge bookkeeping persisted on the settings row so the 5-minute cron
// stays idempotent: which nudges already fired today, last-seen presence, and how
// many mute-minutes have been granted (for over-use pushback). Resets when `day`
// rolls over.
export type NudgeState = {
  day: string; // local day YYYY-MM-DD this state covers
  sentClockIn: boolean; // the 6:15 late-clock-in buzz already fired today
  lastPresentAt: string | null; // ISO of the last fresh present/locked-in capture
  lastAwayNudgeAt: string | null; // ISO of the last "wandered off" buzz
  checkpointsSent: Record<string, boolean>; // checkpoint "at" -> already nudged
  snoozeMinutesToday: number; // total granted mute minutes today
  captureIncident?: {
    key: string;
    startedAt: string;
  } | null;
};

export type Settings = {
  paused: boolean;
  blur: boolean;
  updatedAt: string;
  snoozeUntil: string | null; // ISO; all nudges suppressed until this instant
  nudgeState: NudgeState | null; // today's nudge bookkeeping (see NudgeState)
};

export type TodayStats = {
  snapshots: number; // scoring-window snapshots captured that day
  avgScore: number; // mean focus score across the day's scoring hours (0-100)
  hoursPresent: number; // present snapshots converted to hours (1 decimal)
  headphonesPct: number; // % of scoring-window snapshots wearing headphones
  criticalHours: number; // human-confirmed scoring hours spent on the most critical task
};

// A rolling average over the last N days that had data ("present days"). Built
// from per-day metrics, so missing/non-working days never dilute it.
export type AverageWindow = {
  days: number; // present days actually averaged (<= the window size)
  avgScore: number; // mean focus score across the window's scoring hours (0-100)
  hoursPresent: number; // mean hours present per present day (1 decimal)
  headphonesPct: number; // mean of each day's headphones %
  criticalHours: number; // mean of each day's critical hours
  snapshots: number; // mean scoring-window snapshots per present day
};

export type AverageStats = {
  last7: AverageWindow;
  previous7: AverageWindow; // the 7 present days before last7, for week-over-week deltas
  last30: AverageWindow;
};

// Persisted as scoreboard_entries (Postgres) and scoreboardEntries (local JSON)
// to preserve existing manual reachout/feature data without a migration. The
// manual counts are listed in lib/ledger-fields.ts; a row saved before a count
// existed lacks its key, which reads as 0.
export type LedgerEntry = Partial<ManualCounts> & {
  day: string; // local day YYYY-MM-DD
  featureDone: boolean; // manual: at least one e2e-tested feature shipped that day
  commits: number; // auto: commits to the build repo that day, >= 0
  merges: number; // auto: merged PRs to the build repo that day, >= 0
};
// Effective-dated weekly goals. A row keyed by Monday applies from that week
// forward until the next saved row; earlier weeks never inherit a later goal.
// Rows saved before the channel split carry only `reachouts` (one touches goal).
export type WeeklyGoal = {
  weekStart: string; // Monday YYYY-MM-DD
  reachouts: number; // weekly touches goal, >= 1; on a channel goal always emails + connectionRequests
  hours: number; // weekly hours goal, > 0
  emails?: number; // weekly emails goal; present exactly when connectionRequests is
  connectionRequests?: number; // weekly LinkedIn connection requests goal
};

// One line of the two-way nudge conversation: an outbound bot buzz ("out") or an
// inbound owner reply ("in"). `kind` tags the type (clock-in/8am/away/checkpoint/reply/
// grant/challenge). Read newest-first for the ledger Nudges panel.
export type NudgeMessage = {
  id: string;
  createdAt: string; // ISO timestamp
  direction: "out" | "in";
  kind: string;
  text: string;
};
