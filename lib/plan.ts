import { appTimeZone, shiftDay } from "@/lib/time";

/**
 * The owner's week plan: the rules, with no storage or UI. Runs identically in
 * the browser (optimistic edits) and on the server (the authority), so a change
 * the page accepts is one the server accepts. Times are minutes after local
 * midnight in the app's time zone; days are YYYY-MM-DD keys.
 */

export const PLAN_DAY_START = 5 * 60;
export const PLAN_DAY_END = 24 * 60;
export const PLAN_SNAP_MINUTES = 15;
const DEFAULT_WAKE_TO_DESK_MINUTES = 60;
const MAX_TITLE_LENGTH = 120;
const MAX_ACTUALS_PER_DAY = 200;
const MAX_VOICE_NOTES_PER_DAY = 10;
export const MAX_DAY_NOTE_LENGTH = 2000;
const MAX_DAY_NOTES_PER_DAY = 100;
/** Slack for a note ending "now" on a clock a little ahead of the server's. */
const NOTE_CLOCK_GRACE_MINUTES = 5;

/** `drift` exists only in what happened: nobody plans to drift. */
export type BlockKind = "work" | "away" | "drift";

export type PlanBlock = {
  id: string;
  day: string;
  start: number;
  end: number;
  title: string;
  kind: BlockKind;
  /** Work only. True runs a deadline at the block's length; false counts up. */
  timer: boolean;
};

export type TimerRun = { blockId: string; startedAt: string };
export type FinishedRun = { startedAt: string; stoppedAt: string };

/** A block drafted from a voice note, with what the owner said before the deadline cut. */
export type VoiceProposal = { block: PlanBlock; saidMinutes: number };

/** One evening's note, spoken or typed. Kept as context for later drafts. */
export type VoiceReview = {
  day: string;
  at: string;
  /** What the owner said, or the brain dump they typed. */
  transcript: string;
  /** Absent on notes saved before typing existed, which were all spoken. */
  inputMode?: "voice" | "text";
  /** False when no model drafted tomorrow, so only the transcript exists. */
  planned: boolean;
  wentWrong: string;
  changesTomorrow: string;
  proposals: VoiceProposal[];
  /** True once its proposals are on the calendar, so they can't be added twice. */
  applied: boolean;
};

/** What a stretch of the day was. Each tag maps to one case review label (lib/activity-cases.ts). */
export const NOTE_TAGS = ["work", "research", "paper", "phone", "break", "drift"] as const;
export type NoteTag = (typeof NOTE_TAGS)[number];

/**
 * A few words about one stretch of one day, written as it happens rather than
 * reconstructed in the evening. Minutes are local, end exclusive, and may overlap
 * other notes. `blockId`, when set, names a plan block on the same day.
 */
export type DayNote = {
  id: string;
  day: string;
  startMinute: number;
  endMinute: number;
  /** Trimmed. Empty only when the note has a tag. */
  text: string;
  tag?: NoteTag;
  blockId?: string;
  createdAt: string;
  updatedAt: string;
};

/** A note as a client sends it. The server stamps the times. */
export type NoteDraft = Omit<DayNote, "createdAt" | "updatedAt">;

export type TimelapseAction = "auto" | "start" | "stop" | "confirm";

/** The day's recording switch. Only ever one; a new day's Start replaces it. */
export type TimelapseRun = { day: string; startedAt: string; confirmedAt: string | null; stoppedAt: string | null };

export type PlanDoc = {
  blocks: PlanBlock[];
  /** A day appears here only once the owner corrects it; it then replaces what Tally worked out. */
  actuals: Record<string, PlanBlock[]>;
  run: TimerRun | null;
  finished: Record<string, FinishedRun>;
  wakeToDeskMinutes: number;
  timelapse: TimelapseRun | null;
  reviews: Record<string, VoiceReview>;
  /** Notes queued per day, capped so a stuck page can't flood the Mac. */
  voiceUse: { day: string; count: number } | null;
  /** The recording waiting for the Mac to transcribe it. */
  voiceJob: { day: string; at: string; failed: boolean } | null;
  notes: DayNote[];
};

export type PlanChange =
  | { op: "upsert"; block: PlanBlock }
  | { op: "delete"; id: string }
  | { op: "setActuals"; day: string; blocks: PlanBlock[] }
  | { op: "start"; blockId: string }
  | { op: "stop" }
  | { op: "timelapse"; action: TimelapseAction }
  | { op: "queueVoice" }
  | { op: "failVoice" }
  | { op: "saveReview"; review: VoiceReview }
  | { op: "applyReview"; day: string }
  /** Adding an id that's already saved changes nothing, so a resent add can't undo a later edit. */
  | { op: "addNote"; note: NoteDraft }
  | { op: "editNote"; note: NoteDraft }
  | { op: "deleteNote"; id: string };

/** A well-formed change the plan's rules refuse. Its message is safe to show the owner. */
export class PlanRuleError extends Error {}

export function emptyPlanDoc(): PlanDoc {
  return { blocks: [], actuals: {}, run: null, finished: {}, wakeToDeskMinutes: DEFAULT_WAKE_TO_DESK_MINUTES, timelapse: null, reviews: {}, voiceUse: null, voiceJob: null, notes: [] };
}

function isDayKey(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates one block from outside the process. Throws on any malformed field,
 * so nothing past this point has to re-check shape: start < end, both whole
 * minutes inside the visible day, and a bounded title.
 */
function parseBlock(value: unknown): PlanBlock {
  if (!isRecord(value)) throw new TypeError("block must be an object");
  const { id, day, start, end, title, kind, timer } = value;
  if (typeof id !== "string" || id.length === 0 || id.length > 64) throw new TypeError("block id is invalid");
  if (!isDayKey(day)) throw new TypeError("block day is invalid");
  if (typeof start !== "number" || !Number.isInteger(start) || start < PLAN_DAY_START) throw new TypeError("block start is invalid");
  if (typeof end !== "number" || !Number.isInteger(end) || end > PLAN_DAY_END || end <= start) throw new TypeError("block end is invalid");
  if (typeof title !== "string" || title.length > MAX_TITLE_LENGTH) throw new TypeError("block title is invalid");
  if (kind !== "work" && kind !== "away" && kind !== "drift") throw new TypeError("block kind is invalid");
  if (typeof timer !== "boolean") throw new TypeError("block timer is invalid");
  return { id, day, start, end, title, kind, timer };
}

function isNoteTag(value: unknown): value is NoteTag {
  return (NOTE_TAGS as readonly unknown[]).includes(value);
}

/**
 * Validates a note from outside the process: whole minutes in one day with the end
 * after the start, bounded text that says something (words or a tag), and a known
 * tag. Text is trimmed; a missing or null tag or block means none.
 */
function parseNoteDraft(value: unknown): NoteDraft {
  if (!isRecord(value)) throw new TypeError("note must be an object");
  const { id, day, startMinute, endMinute, text, tag, blockId } = value;
  if (typeof id !== "string" || id.length === 0 || id.length > 64) throw new TypeError("note id is invalid");
  if (!isDayKey(day)) throw new TypeError("note day is invalid");
  if (typeof startMinute !== "number" || !Number.isInteger(startMinute) || startMinute < 0) throw new TypeError("note start is invalid");
  if (typeof endMinute !== "number" || !Number.isInteger(endMinute) || endMinute > PLAN_DAY_END || endMinute <= startMinute) {
    throw new TypeError("note end is invalid");
  }
  if (typeof text !== "string" || text.length > MAX_DAY_NOTE_LENGTH) throw new TypeError("note text is invalid");
  const noteTag = tag ?? undefined;
  if (noteTag !== undefined && !isNoteTag(noteTag)) throw new TypeError("note tag is invalid");
  const linked = blockId ?? undefined;
  if (linked !== undefined && (typeof linked !== "string" || linked.length === 0 || linked.length > 64)) {
    throw new TypeError("note blockId is invalid");
  }
  const trimmed = text.trim();
  if (!trimmed && !noteTag) throw new TypeError("note is empty");
  return { id, day, startMinute, endMinute, text: trimmed, ...(noteTag ? { tag: noteTag } : {}), ...(linked ? { blockId: linked } : {}) };
}

/** Validates a saved note, timestamps included. */
export function parseDayNote(value: unknown): DayNote {
  const draft = parseNoteDraft(value);
  const { createdAt, updatedAt } = value as Record<string, unknown>;
  if (typeof createdAt !== "string" || typeof updatedAt !== "string") throw new TypeError("note times are invalid");
  return { ...draft, createdAt, updatedAt };
}

/** Parses a request body into a change. Throws TypeError on anything else; unknown fields are dropped. */
export function parsePlanChange(value: unknown): PlanChange {
  if (!isRecord(value)) throw new TypeError("change must be an object");
  switch (value.op) {
    case "upsert":
      return { op: "upsert", block: parseBlock(value.block) };
    case "delete":
      if (typeof value.id !== "string" || value.id.length === 0) throw new TypeError("id is invalid");
      return { op: "delete", id: value.id };
    case "setActuals": {
      if (!isDayKey(value.day)) throw new TypeError("day is invalid");
      if (!Array.isArray(value.blocks) || value.blocks.length > MAX_ACTUALS_PER_DAY) throw new TypeError("blocks are invalid");
      const day = value.day;
      const blocks = value.blocks.map(parseBlock);
      if (blocks.some((block) => block.day !== day)) throw new TypeError("blocks must belong to the day");
      return { op: "setActuals", day, blocks };
    }
    case "start":
      if (typeof value.blockId !== "string" || value.blockId.length === 0) throw new TypeError("blockId is invalid");
      return { op: "start", blockId: value.blockId };
    case "stop":
      return { op: "stop" };
    case "applyReview":
      if (!isDayKey(value.day)) throw new TypeError("day is invalid");
      return { op: "applyReview", day: value.day };
    case "addNote":
    case "editNote":
      return { op: value.op, note: parseNoteDraft(value.note) };
    case "deleteNote":
      if (typeof value.id !== "string" || value.id.length === 0) throw new TypeError("id is invalid");
      return { op: "deleteNote", id: value.id };
    default:
      throw new TypeError("unknown change");
  }
}

/** Parses a stored document. Throws rather than guessing, so a damaged file never reads as an empty plan. */
export function parsePlanDoc(value: unknown): PlanDoc {
  if (!isRecord(value) || !Array.isArray(value.blocks) || !isRecord(value.actuals) || !isRecord(value.finished)) {
    throw new TypeError("Invalid plan document");
  }
  const run = value.run;
  if (run !== null && (!isRecord(run) || typeof run.blockId !== "string" || typeof run.startedAt !== "string")) {
    throw new TypeError("Invalid plan run");
  }
  const actuals: PlanDoc["actuals"] = {};
  for (const [day, blocks] of Object.entries(value.actuals)) {
    if (!isDayKey(day) || !Array.isArray(blocks)) throw new TypeError("Invalid plan actuals");
    actuals[day] = blocks.map(parseBlock);
  }
  const wakeToDeskMinutes = value.wakeToDeskMinutes;
  if (typeof wakeToDeskMinutes !== "number" || !Number.isInteger(wakeToDeskMinutes) || wakeToDeskMinutes < 0) {
    throw new TypeError("Invalid wake setting");
  }
  return {
    blocks: value.blocks.map(parseBlock),
    actuals,
    run: run === null ? null : { blockId: run.blockId as string, startedAt: run.startedAt as string },
    finished: value.finished as PlanDoc["finished"],
    wakeToDeskMinutes,
    // Absent on documents saved before the timelapse switch existed.
    timelapse: isRecord(value.timelapse) ? (value.timelapse as TimelapseRun) : null,
    reviews: isRecord(value.reviews) ? (value.reviews as PlanDoc["reviews"]) : {},
    voiceUse: isRecord(value.voiceUse) ? (value.voiceUse as PlanDoc["voiceUse"]) : null,
    voiceJob: isRecord(value.voiceJob) ? (value.voiceJob as PlanDoc["voiceJob"]) : null,
    // Absent on documents saved before day notes existed.
    notes: Array.isArray(value.notes) ? value.notes.map(parseDayNote) : [],
  };
}

function finishRun(doc: PlanDoc, stoppedAt: string): PlanDoc {
  if (!doc.run) return doc;
  return {
    ...doc,
    run: null,
    finished: { ...doc.finished, [doc.run.blockId]: { startedAt: doc.run.startedAt, stoppedAt } },
  };
}

/**
 * Applies one change and returns a new document; the input is never mutated.
 *
 * `today` and `nowIso` must come from the caller's trusted clock: the server's,
 * when it is the authority. Rules:
 * - Plan days before `today` are locked: their blocks can't change, be created
 *   or be deleted, and a block can't be moved onto or off one.
 * - Plans hold only work and away blocks. Drift is only valid in what happened.
 * - What happened can be corrected for today and earlier, never for the future.
 * - One timer at a time: starting a block finishes whatever was running, and
 *   only today's titled work blocks can start.
 * - Deleting the running block ends the run without recording it.
 * - Notes can be written for any day up to now, never past it. A note's block
 *   link is kept only if that block is on the note's day; otherwise the note
 *   saves unlinked, so a note queued offline is never lost to a moved block.
 *
 * Throws PlanRuleError when a rule refuses the change.
 */
export function applyPlanChange(doc: PlanDoc, change: PlanChange, today: string, nowIso: string): PlanDoc {
  switch (change.op) {
    case "upsert": {
      const { block } = change;
      if (block.kind === "drift") throw new PlanRuleError("Drift can't be planned.");
      const existing = doc.blocks.find((candidate) => candidate.id === block.id);
      if (block.day < today || (existing && existing.day < today)) throw new PlanRuleError("Past days are locked.");
      const blocks = existing
        ? doc.blocks.map((candidate) => (candidate.id === block.id ? block : candidate))
        : [...doc.blocks, block];
      return { ...doc, blocks };
    }
    case "delete": {
      const existing = doc.blocks.find((candidate) => candidate.id === change.id);
      if (!existing) return doc;
      if (existing.day < today) throw new PlanRuleError("Past days are locked.");
      return {
        ...doc,
        blocks: doc.blocks.filter((candidate) => candidate.id !== change.id),
        run: doc.run?.blockId === change.id ? null : doc.run,
      };
    }
    case "setActuals": {
      if (change.day > today) throw new PlanRuleError("That day hasn't happened yet.");
      return { ...doc, actuals: { ...doc.actuals, [change.day]: change.blocks } };
    }
    case "start": {
      const block = doc.blocks.find((candidate) => candidate.id === change.blockId);
      if (!block || block.day !== today || block.kind !== "work" || !block.title.trim()) {
        throw new PlanRuleError("Only today's named work blocks can start.");
      }
      return { ...finishRun(doc, nowIso), run: { blockId: block.id, startedAt: nowIso } };
    }
    case "stop":
      return finishRun(doc, nowIso);
    case "timelapse":
      return { ...doc, timelapse: nextTimelapse(doc.timelapse, change.action, today, nowIso) };
    case "queueVoice":
      return { ...doc, voiceUse: countNote(doc, today), voiceJob: { day: today, at: nowIso, failed: false } };
    case "failVoice":
      return { ...doc, voiceJob: doc.voiceJob && { ...doc.voiceJob, failed: true } };
    case "saveReview": {
      const { review } = change;
      if (review.day > today) throw new PlanRuleError("That day hasn't happened yet.");
      // A spoken note was counted when it was queued; a typed one is counted here. A
      // typed note leaves a recording waiting for the Mac alone unless it's that day's.
      const typed = review.inputMode === "text";
      return {
        ...doc,
        reviews: { ...doc.reviews, [review.day]: review },
        voiceUse: typed ? countNote(doc, today) : doc.voiceUse,
        voiceJob: typed && doc.voiceJob?.day !== review.day ? doc.voiceJob : null,
      };
    }
    case "applyReview": {
      const review = doc.reviews[change.day];
      if (!review) throw new PlanRuleError("That voice note is gone.");
      if (review.applied) return doc;
      const drafted = review.proposals.map((proposal) => proposal.block);
      if (drafted.some((block) => block.day < today)) throw new PlanRuleError("Past days are locked.");
      return {
        ...doc,
        blocks: [...doc.blocks, ...drafted],
        reviews: { ...doc.reviews, [change.day]: { ...review, applied: true } },
      };
    }
    case "addNote": {
      if (doc.notes.some((note) => note.id === change.note.id)) return doc;
      checkNoteTime(change.note, today, nowIso);
      if (doc.notes.filter((note) => note.day === change.note.day).length >= MAX_DAY_NOTES_PER_DAY) {
        throw new PlanRuleError("That day has all the notes it can hold.");
      }
      return { ...doc, notes: [...doc.notes, { ...linkedNote(doc, change.note), createdAt: nowIso, updatedAt: nowIso }] };
    }
    case "editNote": {
      const existing = doc.notes.find((note) => note.id === change.note.id);
      if (!existing) throw new PlanRuleError("That note is gone.");
      checkNoteTime(change.note, today, nowIso);
      const edited: DayNote = { ...linkedNote(doc, change.note), createdAt: existing.createdAt, updatedAt: nowIso };
      return { ...doc, notes: doc.notes.map((note) => (note.id === edited.id ? edited : note)) };
    }
    case "deleteNote":
      return doc.notes.some((note) => note.id === change.id)
        ? { ...doc, notes: doc.notes.filter((note) => note.id !== change.id) }
        : doc;
  }
}

function checkNoteTime(note: NoteDraft, today: string, nowIso: string): void {
  const nowMinutes = localMinutes(new Date(nowIso), appTimeZone());
  if (note.day > today || (note.day === today && note.endMinute > nowMinutes + NOTE_CLOCK_GRACE_MINUTES)) {
    throw new PlanRuleError("A note can't end after now.");
  }
}

function linkedNote(doc: PlanDoc, note: NoteDraft): NoteDraft {
  if (!note.blockId || doc.blocks.some((block) => block.id === note.blockId && block.day === note.day)) return note;
  const { id, day, startMinute, endMinute, text, tag } = note;
  return { id, day, startMinute, endMinute, text, ...(tag ? { tag } : {}) };
}

/** One day's notes in time order. */
export function notesForDay(doc: PlanDoc, day: string): DayNote[] {
  return doc.notes
    .filter((note) => note.day === day)
    .sort((left, right) => left.startMinute - right.startMinute || left.endMinute - right.endMinute);
}

/** Today's note count plus this one. Spoken and typed notes share the cap; PlanRuleError once it's reached. */
export function countNote(doc: PlanDoc, today: string): { day: string; count: number } {
  const used = doc.voiceUse?.day === today ? doc.voiceUse.count : 0;
  if (used >= MAX_VOICE_NOTES_PER_DAY) throw new PlanRuleError("That's enough notes for today. Try again tomorrow.");
  return { day: today, count: used + 1 };
}

function nextTimelapse(current: TimelapseRun | null, action: TimelapseAction, today: string, nowIso: string): TimelapseRun | null {
  const running = current && current.day === today && !current.stoppedAt ? current : null;
  switch (action) {
    case "auto":
      // The day's first check-in starts it once. Ending it means it stays ended today.
      return current?.day === today ? current : { day: today, startedAt: nowIso, confirmedAt: null, stoppedAt: null };
    case "start":
      // Pressing Start twice doesn't restart the clock.
      return running ?? { day: today, startedAt: nowIso, confirmedAt: null, stoppedAt: null };
    case "stop":
      return running ? { ...running, stoppedAt: nowIso } : current;
    case "confirm":
      return running ? { ...running, confirmedAt: running.confirmedAt ?? nowIso } : current;
  }
}

/**
 * Whether the timelapse should be recording right now. A run belongs to the day it
 * started, so one nobody stopped ends itself at midnight and the camera goes off.
 */
export function timelapseStatus(doc: PlanDoc, today: string): { running: boolean; confirmed: boolean; ended: boolean; startedAt: string | null } {
  const run = doc.timelapse;
  const running = Boolean(run && run.day === today && !run.stoppedAt);
  return {
    running,
    confirmed: running && Boolean(run?.confirmedAt),
    ended: Boolean(run && run.day === today && run.stoppedAt),
    startedAt: running && run ? run.startedAt : null,
  };
}

/** The seven day keys of the Monday-start week beginning at `weekStart`. */
export function weekDays(weekStart: string): string[] {
  return Array.from({ length: 7 }, (_, offset) => shiftDay(weekStart, offset));
}

/** The block Start should offer: today's earliest named work block that isn't finished or already over. */
export function nextBlock(doc: PlanDoc, today: string, nowMinutes: number): PlanBlock | null {
  const candidates = doc.blocks
    .filter((block) => block.day === today && block.kind === "work" && block.title.trim() && !doc.finished[block.id] && block.end > nowMinutes)
    .sort((left, right) => left.start - right.start);
  return candidates[0] ?? null;
}

function plannedWorkMinutes(doc: PlanDoc, day: string, fromMinute = 0): number {
  return doc.blocks
    .filter((block) => block.day === day && block.kind === "work")
    .reduce((sum, block) => sum + Math.max(0, block.end - Math.max(block.start, fromMinute)), 0);
}

/**
 * Hours one day contributes to where the week lands. Past days count only what
 * was logged, future days only what's planned, and today counts what's logged
 * plus the planned work still ahead, so a block already missed never counts.
 */
export function dayLandingHours(doc: PlanDoc, day: string, today: string, nowMinutes: number, loggedHours: number): number {
  if (day < today) return loggedHours;
  if (day > today) return plannedWorkMinutes(doc, day) / 60;
  return loggedHours + plannedWorkMinutes(doc, day, nowMinutes) / 60;
}

/** When the owner must wake for this day's first block, or null with nothing planned. */
export function wakeTime(doc: PlanDoc, day: string): number | null {
  const first = doc.blocks.filter((block) => block.day === day).sort((left, right) => left.start - right.start)[0];
  return first ? Math.max(0, first.start - doc.wakeToDeskMinutes) : null;
}

/** Side-by-side placement for overlapping blocks. `lane` of `lanes`, per id; touching blocks don't overlap. */
export function layoutLanes(blocks: readonly Pick<PlanBlock, "id" | "start" | "end">[]): Map<string, { lane: number; lanes: number }> {
  const sorted = [...blocks].sort((left, right) => left.start - right.start || right.end - left.end);
  const placed = new Map<string, { lane: number; lanes: number }>();
  let group: { id: string; lane: number }[] = [];
  let laneEnds: number[] = [];
  let groupEnd = -1;
  const flush = () => {
    for (const member of group) placed.set(member.id, { lane: member.lane, lanes: laneEnds.length });
    group = [];
    laneEnds = [];
  };
  for (const block of sorted) {
    if (block.start >= groupEnd) {
      flush();
      groupEnd = -1;
    }
    let lane = laneEnds.findIndex((end) => end <= block.start);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = block.end;
    group.push({ id: block.id, lane });
    groupEnd = Math.max(groupEnd, block.end);
  }
  flush();
  return placed;
}

export function formatClock(minutes: number): string {
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Minutes after local midnight for an instant, in the given zone. */
export function localMinutes(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  return Number(parts.find((part) => part.type === "hour")?.value) * 60 + Number(parts.find((part) => part.type === "minute")?.value);
}
