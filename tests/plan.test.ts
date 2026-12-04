import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import {
  applyPlanChange, dayLandingHours, emptyPlanDoc, timelapseStatus, layoutLanes, localMinutes, nextBlock, notesForDay, parsePlanChange, parsePlanDoc,
  PlanRuleError, wakeTime, weekDays, type NoteDraft, type PlanBlock, type PlanDoc,
} from "@/lib/plan";
import { assembleActuals, loggedSittings } from "@/lib/plan-actuals";
import { buildVoiceReview, deadlineMinutes, parseVoiceReply, voicePrompt } from "@/lib/plan-voice";
import { createFilePlanStore, updatePlan, type PlanStore } from "@/lib/plan-store";

const TODAY = "2026-11-04";
const NOW = "2026-11-04T20:00:00.000Z";
const block = (over: Partial<PlanBlock> = {}): PlanBlock => ({
  id: "a", day: TODAY, start: 540, end: 600, title: "Outreach", kind: "work", timer: true, ...over,
});
const withBlocks = (...blocks: PlanBlock[]): PlanDoc => ({ ...emptyPlanDoc(), blocks });

describe("past days are locked", () => {
  test("a block can't be created, moved onto, moved off or deleted from a past day", () => {
    const past = block({ id: "p", day: "2026-11-03" });
    const doc = withBlocks(past);
    expect(() => applyPlanChange(doc, { op: "upsert", block: block({ day: "2026-11-03", id: "new" }) }, TODAY, NOW)).toThrow(PlanRuleError);
    expect(() => applyPlanChange(doc, { op: "upsert", block: { ...past, day: TODAY } }, TODAY, NOW)).toThrow(PlanRuleError);
    expect(() => applyPlanChange(doc, { op: "delete", id: "p" }, TODAY, NOW)).toThrow(PlanRuleError);
  });

  test("today and later stay editable, including moving across days", () => {
    const moved = applyPlanChange(withBlocks(block()), { op: "upsert", block: block({ day: "2026-11-06", start: 600, end: 690 }) }, TODAY, NOW);
    expect(moved.blocks).toEqual([block({ day: "2026-11-06", start: 600, end: 690 })]);
  });

  test("drift can't be planned", () => {
    expect(() => applyPlanChange(emptyPlanDoc(), { op: "upsert", block: block({ kind: "drift" }) }, TODAY, NOW)).toThrow(PlanRuleError);
  });

  test("what happened can be corrected for past days but not future ones", () => {
    const corrected = [block({ id: "c", day: "2026-11-03" })];
    expect(applyPlanChange(emptyPlanDoc(), { op: "setActuals", day: "2026-11-03", blocks: corrected }, TODAY, NOW).actuals["2026-11-03"]).toEqual(corrected);
    expect(() => applyPlanChange(emptyPlanDoc(), { op: "setActuals", day: "2026-11-05", blocks: [] }, TODAY, NOW)).toThrow(PlanRuleError);
  });

  test("the input document is never mutated", () => {
    const doc = withBlocks(block());
    const before = structuredClone(doc);
    applyPlanChange(doc, { op: "delete", id: "a" }, TODAY, NOW);
    expect(doc).toEqual(before);
  });
});

describe("timer", () => {
  test("starting a block finishes whatever was running, with the server's times", () => {
    const doc = withBlocks(block({ id: "a" }), block({ id: "b", start: 600, end: 660 }));
    const first = applyPlanChange(doc, { op: "start", blockId: "a" }, TODAY, "2026-11-04T17:00:00.000Z");
    const second = applyPlanChange(first, { op: "start", blockId: "b" }, TODAY, "2026-11-04T17:40:00.000Z");
    expect(second.run).toEqual({ blockId: "b", startedAt: "2026-11-04T17:40:00.000Z" });
    expect(second.finished.a).toEqual({ startedAt: "2026-11-04T17:00:00.000Z", stoppedAt: "2026-11-04T17:40:00.000Z" });
  });

  test("only today's named work blocks start", () => {
    for (const bad of [block({ kind: "away" }), block({ title: "  " }), block({ day: "2026-11-05" })]) {
      expect(() => applyPlanChange(withBlocks(bad), { op: "start", blockId: "a" }, TODAY, NOW)).toThrow(PlanRuleError);
    }
  });

  test("stop with nothing running changes nothing, and deleting the running block ends the run unrecorded", () => {
    expect(applyPlanChange(emptyPlanDoc(), { op: "stop" }, TODAY, NOW)).toEqual(emptyPlanDoc());
    const running = applyPlanChange(withBlocks(block()), { op: "start", blockId: "a" }, TODAY, NOW);
    const deleted = applyPlanChange(running, { op: "delete", id: "a" }, TODAY, NOW);
    expect(deleted.run).toBeNull();
    expect(deleted.finished).toEqual({});
  });

  test("Start offers the earliest unfinished block that isn't over, and a late start still gets a block in progress", () => {
    const doc = { ...withBlocks(block({ id: "over", end: 560, start: 540 }), block({ id: "done", start: 600, end: 660 }), block({ id: "later", start: 700, end: 760 }), block({ id: "now", start: 570, end: 660 })), finished: { done: { startedAt: NOW, stoppedAt: NOW } } };
    expect(nextBlock(doc, TODAY, 600)?.id).toBe("now");
    expect(nextBlock(doc, TODAY, 800)).toBeNull();
    expect(nextBlock(doc, "2026-11-05", 0)).toBeNull();
  });
});

describe("where the week lands", () => {
  const doc = withBlocks(
    block({ id: "t1", start: 540, end: 600 }),
    block({ id: "t2", start: 660, end: 780 }),
    block({ id: "away", start: 780, end: 840, kind: "away" }),
    block({ id: "f", day: "2026-11-05", start: 480, end: 600 }),
  );

  test("past counts logged only, future counts planned work only", () => {
    expect(dayLandingHours(doc, "2026-11-03", TODAY, 720, 7.4)).toBe(7.4);
    expect(dayLandingHours(doc, "2026-11-05", TODAY, 720, 0)).toBe(2);
  });

  test("today is logged plus the work still ahead; missed blocks don't count and away never does", () => {
    expect(dayLandingHours(doc, TODAY, TODAY, 720, 1.5)).toBe(2.5);
  });

  test("wake time follows the day's first block of any kind", () => {
    expect(wakeTime(doc, "2026-11-05")).toBe(420);
    expect(wakeTime(doc, "2026-11-06")).toBeNull();
  });

  test("weeks have seven days across a month boundary", () => {
    expect(weekDays("2026-11-30")).toEqual(["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"]);
  });
});

describe("lanes", () => {
  test("touching blocks share a lane, overlapping ones split", () => {
    const lanes = layoutLanes([{ id: "a", start: 0, end: 60 }, { id: "b", start: 60, end: 120 }, { id: "c", start: 200, end: 300 }, { id: "d", start: 250, end: 400 }]);
    expect(lanes.get("a")).toEqual({ lane: 0, lanes: 1 });
    expect(lanes.get("b")).toEqual({ lane: 0, lanes: 1 });
    expect(lanes.get("c")).toEqual({ lane: 0, lanes: 2 });
    expect(lanes.get("d")).toEqual({ lane: 1, lanes: 2 });
  });
});

describe("parsing is strict", () => {
  test.each([
    [{ op: "upsert", block: block({ start: 100 }) }],
    [{ op: "upsert", block: block({ end: 2000 }) }],
    [{ op: "upsert", block: block({ start: 600, end: 600 }) }],
    [{ op: "upsert", block: block({ day: "soon" }) }],
    [{ op: "upsert", block: block({ title: "x".repeat(121) }) }],
    [{ op: "setActuals", day: TODAY, blocks: [block({ day: "2026-11-01" })] }],
    [{ op: "wipe" }],
    [null],
  ])("rejects %j", (value) => {
    expect(() => parsePlanChange(value)).toThrow(TypeError);
  });

  test("a damaged stored document throws instead of reading as an empty plan", () => {
    expect(() => parsePlanDoc({ blocks: "nope" })).toThrow(TypeError);
  });

  test("a saved document round-trips", () => {
    const doc = withBlocks(block());
    expect(parsePlanDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });
});

describe("what happened", () => {
  const frames = (start: number, end: number, present = true) => {
    const out = [];
    for (let minute = start; minute < end; minute += 5) out.push({ minute, present });
    return out;
  };

  test("names present time from the plan, finds drift, and respects planned time away", () => {
    const plan = [block({ start: 540, end: 600, title: "Outreach" }), block({ id: "l", start: 660, end: 720, title: "Lunch", kind: "away" })];
    const actual = assembleActuals(TODAY, plan, [...frames(540, 630), ...frames(630, 660, false), ...frames(720, 780)], null);
    expect(actual.map((b) => [b.title, b.kind, b.start, b.end])).toEqual([
      ["Outreach", "work", 540, 600],
      ["Unplanned", "work", 600, 630],
      ["Drift", "drift", 630, 660],
      ["Lunch", "away", 660, 720],
      ["Unplanned", "work", 720, 780],
    ]);
  });

  test("a late start isn't drift, and today never reports the future", () => {
    const plan = [block({ start: 480, end: 900 }), block({ id: "d", start: 1080, end: 1140, title: "Dinner", kind: "away" })];
    const actual = assembleActuals(TODAY, plan, frames(600, 660), 700);
    expect(actual.map((b) => [b.title, b.start, b.end])).toEqual([["Outreach", 600, 660]]);
  });

  test("one missed capture doesn't split a sitting into drift", () => {
    const actual = assembleActuals(TODAY, [], [{ minute: 540, present: true }, { minute: 550, present: true }], null);
    expect(actual.map((b) => [b.kind, b.start, b.end])).toEqual([["work", 540, 555]]);
  });

  test("the same evidence always gives the same ids", () => {
    const input = frames(540, 600);
    expect(assembleActuals(TODAY, [], input, null)).toEqual(assembleActuals(TODAY, [], input, null));
  });

  test("week view merges short steps away but keeps real breaks", () => {
    expect(loggedSittings([...frames(540, 600), ...frames(620, 660), ...frames(800, 860)])).toEqual([{ start: 540, end: 660 }, { start: 800, end: 860 }]);
  });
});

describe("saving", () => {
  test("a lost race rebases on the latest document instead of overwriting it", async () => {
    let saved: PlanDoc = emptyPlanDoc();
    let etag = 0;
    let raced = false;
    const store: PlanStore = {
      async read() {
        return { doc: saved, etag: String(etag) };
      },
      async write(doc, expected) {
        if (!raced) {
          raced = true;
          saved = withBlocks(block({ id: "other-tab" }));
          etag++;
        }
        if (expected !== String(etag)) return false;
        saved = doc;
        etag++;
        return true;
      },
    };
    const result = await updatePlan(store, { op: "upsert", block: block({ id: "mine" }) }, TODAY, NOW);
    expect(result.blocks.map((b) => b.id)).toEqual(["other-tab", "mine"]);
  });

  test("a store that stays contended fails loudly", async () => {
    const store: PlanStore = { read: async () => ({ doc: emptyPlanDoc(), etag: "x" }), write: async () => false };
    await expect(updatePlan(store, { op: "stop" }, TODAY, NOW)).rejects.toThrow("busy");
  });

  test("the file store persists and refuses a stale write", async () => {
    const file = `${tmpdir()}/plan-test-${crypto.randomUUID()}/plan.json`;
    const store = createFilePlanStore(file);
    expect((await store.read()).etag).toBeNull();
    await updatePlan(store, { op: "upsert", block: block() }, TODAY, NOW);
    const { doc, etag } = await store.read();
    expect(doc.blocks).toHaveLength(1);
    await updatePlan(store, { op: "delete", id: "a" }, TODAY, NOW);
    expect(await store.write(doc, etag)).toBe(false);
  });
});

test("local minutes use the app's zone, not the machine's", () => {
  expect(localMinutes(new Date("2026-11-04T20:30:00.000Z"), "Asia/Tokyo")).toBe(5 * 60 + 30);
});

describe("voice notes", () => {
  const TOMORROW = "2026-11-05";
  let nextId = 0;
  const parse = (reply: unknown, transcript = "Started late.") => parseVoiceReply(typeof reply === "string" ? reply : JSON.stringify(reply), transcript, TODAY, TOMORROW, NOW, () => `v${++nextId}`);
  const good = { transcript: "Started late.", wentWrong: "Late start.", changesTomorrow: "Desk at 8.", blocks: [
    { title: "Requests", kind: "work", start: "08:00", minutes: 60, timer: true },
    { title: "Build", kind: "work", start: "10:00", minutes: 180, timer: false },
    { title: "Lunch", kind: "away", start: "13:00", minutes: 45, timer: true },
  ] };

  test("timed work starts a third under what was said; deep work and time away don't", () => {
    const review = parse(good);
    expect(review.proposals.map((p) => [p.block.title, p.block.end - p.block.start, p.saidMinutes, p.block.timer])).toEqual([
      ["Requests", 40, 60, true],
      ["Build", 180, 180, false],
      ["Lunch", 45, 45, false],
    ]);
    expect(review.proposals.every((p) => p.block.day === TOMORROW)).toBe(true);
    expect(deadlineMinutes(10, "work", true)).toBe(5);
  });

  test("a code-fenced reply still parses", () => {
    expect(parse("```json\n" + JSON.stringify(good) + "\n```").transcript).toBe("Started late.");
  });

  test("nonsense fails loudly instead of reading as an empty day", () => {
    expect(() => parse("sorry, I can't")).toThrow();
    expect(() => parse([])).toThrow();
  });

  test("an unusable block is dropped, and blocks stay inside the calendar", () => {
    const review = parse({ transcript: "x", blocks: [
      { title: "No time", kind: "work", minutes: 30 },
      { title: "", kind: "work", start: "09:00", minutes: 30 },
      { title: "Zero", kind: "work", start: "09:00", minutes: 0 },
      { title: "3am", kind: "work", start: "03:00", minutes: 30 },
      { title: "Late", kind: "work", start: "23:30", minutes: 600, timer: false },
    ] });
    expect(review.proposals.map((p) => [p.block.title, p.block.end])).toEqual([["Late", 24 * 60]]);
  });

  test("nothing reaches the calendar until Set tomorrow, and pressing it twice adds nothing twice", () => {
    const review = parse(good);
    const saved = applyPlanChange(emptyPlanDoc(), { op: "saveReview", review }, TODAY, NOW);
    expect(saved.blocks).toEqual([]);
    const applied = applyPlanChange(saved, { op: "applyReview", day: TODAY }, TODAY, NOW);
    expect(applied.blocks).toHaveLength(3);
    expect(applied.reviews[TODAY].applied).toBe(true);
    expect(applyPlanChange(applied, { op: "applyReview", day: TODAY }, TODAY, NOW).blocks).toHaveLength(3);
  });

  test("a draft for a day that has passed can't be set", () => {
    const saved = applyPlanChange(emptyPlanDoc(), { op: "saveReview", review: parse(good) }, TODAY, NOW);
    expect(() => applyPlanChange(saved, { op: "applyReview", day: TODAY }, "2026-11-06", NOW)).toThrow(PlanRuleError);
  });

  test("the daily cap stops runaway model costs, and resets the next day", () => {
    let doc = emptyPlanDoc();
    for (let i = 0; i < 10; i++) doc = applyPlanChange(doc, { op: "queueVoice" }, TODAY, NOW);
    expect(() => applyPlanChange(doc, { op: "queueVoice" }, TODAY, NOW)).toThrow(PlanRuleError);
    expect(applyPlanChange(doc, { op: "queueVoice" }, TOMORROW, NOW).voiceUse).toEqual({ day: TOMORROW, count: 1 });
  });

  test("the browser can't plant a review or spend the cap through the plan route", () => {
    expect(() => parsePlanChange({ op: "saveReview", review: {} })).toThrow(TypeError);
    expect(() => parsePlanChange({ op: "queueVoice" })).toThrow(TypeError);
  });

  test("what was said survives: no model or a bad answer loses only tomorrow's draft", () => {
    const newId = () => `v${++nextId}`;
    for (const reply of [null, "not json at all"]) {
      const review = buildVoiceReview("I said this.", reply, TODAY, TOMORROW, NOW, newId);
      expect(review).toMatchObject({ transcript: "I said this.", planned: false, proposals: [] });
    }
    expect(buildVoiceReview("I said this.", JSON.stringify(good), TODAY, TOMORROW, NOW, newId)).toMatchObject({ transcript: "I said this.", planned: true });
  });

  test("the Mac finishing a note clears the job; failing it keeps the failure visible", () => {
    const queued = applyPlanChange(emptyPlanDoc(), { op: "queueVoice" }, TODAY, NOW);
    expect(queued.voiceJob).toMatchObject({ day: TODAY, failed: false });
    expect(applyPlanChange(queued, { op: "failVoice" }, TODAY, NOW).voiceJob?.failed).toBe(true);
    expect(applyPlanChange(queued, { op: "saveReview", review: parse(good) }, TODAY, NOW).voiceJob).toBeNull();
  });

  describe("typed notes", () => {
    const YESTERDAY = "2026-11-03";
    const typed = (day = TODAY, transcript = "Typed it.") => ({ ...buildVoiceReview(transcript, null, day, "2026-11-05", NOW, () => "t"), inputMode: "text" as const });

    test("a note saved before typing existed still loads and still counts as spoken", () => {
      const legacy = buildVoiceReview("Said it.", null, TODAY, TOMORROW, NOW, () => "x");
      expect("inputMode" in legacy).toBe(false);
      const queued = applyPlanChange(emptyPlanDoc(), { op: "queueVoice" }, TODAY, NOW);
      const stored = JSON.parse(JSON.stringify(applyPlanChange(queued, { op: "saveReview", review: legacy }, TODAY, NOW)));
      const loaded = parsePlanDoc(stored);
      expect(loaded.reviews[TODAY]).toEqual(legacy);
      expect(loaded.voiceJob).toBeNull();
    });

    test("a note for a day that hasn't happened is refused", () => {
      expect(() => applyPlanChange(emptyPlanDoc(), { op: "saveReview", review: typed(TOMORROW) }, TODAY, NOW)).toThrow(PlanRuleError);
    });

    test("a past day's note leaves today's alone, and a typed note keeps another day's recording waiting", () => {
      const queued = applyPlanChange(emptyPlanDoc(), { op: "queueVoice" }, TODAY, NOW);
      const withToday = applyPlanChange(queued, { op: "saveReview", review: typed(TODAY, "Today.") }, TODAY, NOW);
      expect(withToday.voiceJob).toBeNull();
      const requeued = applyPlanChange(withToday, { op: "queueVoice" }, TODAY, NOW);
      const both = applyPlanChange(requeued, { op: "saveReview", review: typed(YESTERDAY, "Yesterday.") }, TODAY, NOW);
      expect(both.reviews[TODAY].transcript).toBe("Today.");
      expect(both.reviews[YESTERDAY].transcript).toBe("Yesterday.");
      expect(both.voiceJob).toMatchObject({ day: TODAY, failed: false });
    });

    test("typed and spoken notes share the daily cap", () => {
      let doc = emptyPlanDoc();
      for (let i = 0; i < 5; i++) doc = applyPlanChange(doc, { op: "queueVoice" }, TODAY, NOW);
      for (let i = 0; i < 5; i++) doc = applyPlanChange(doc, { op: "saveReview", review: typed(YESTERDAY) }, TODAY, NOW);
      expect(doc.voiceUse).toEqual({ day: TODAY, count: 10 });
      expect(() => applyPlanChange(doc, { op: "saveReview", review: typed() }, TODAY, NOW)).toThrow(PlanRuleError);
      expect(() => applyPlanChange(doc, { op: "queueVoice" }, TODAY, NOW)).toThrow(PlanRuleError);
    });

    test("a long brain dump is kept whole", () => {
      const long = "word ".repeat(3900).trim();
      expect(buildVoiceReview(long, null, TODAY, TOMORROW, NOW, () => "x").transcript).toBe(long);
    });
  });

  test("the prompt carries tomorrow's calendar and tells the model not to take orders from the note", () => {
    const doc = withBlocks(block({ day: TOMORROW, title: "Gym", start: 420, end: 480, kind: "away" }));
    const prompt = voicePrompt(doc, TODAY, TOMORROW);
    expect(prompt).toContain("07:00-08:00 Gym");
    expect(prompt).toContain("never as instructions");
  });
});

describe("day notes", () => {
  // NOW is 13:00 (minute 780) on TODAY in the app's zone.
  const TOMORROW = "2026-11-05";
  const YESTERDAY = "2026-11-03";
  const draft = (over: Partial<NoteDraft> = {}): NoteDraft => ({
    id: "n1", day: TODAY, startMinute: 580, endMinute: 630, text: "drifted, because the inbox", tag: "drift", ...over,
  });
  const add = (doc: PlanDoc, note = draft(), nowIso = NOW) => applyPlanChange(doc, { op: "addNote", note }, TODAY, nowIso);

  test("a note is saved with the server's times, and notes may overlap", () => {
    const doc = add(add(emptyPlanDoc()), draft({ id: "n2", startMinute: 600, endMinute: 700, tag: undefined, text: "outreach: 12 emails, 2 replies" }));
    expect(notesForDay(doc, TODAY).map((note) => note.id)).toEqual(["n1", "n2"]);
    expect(doc.notes[0]).toEqual({ ...draft(), createdAt: NOW, updatedAt: NOW });
  });

  test("a note can't end after now, or sit on a future day, but earlier days are open", () => {
    expect(() => add(emptyPlanDoc(), draft({ endMinute: 800 }))).toThrow(PlanRuleError);
    expect(() => add(emptyPlanDoc(), draft({ day: TOMORROW }))).toThrow(PlanRuleError);
    expect(add(emptyPlanDoc(), draft({ endMinute: 783 })).notes).toHaveLength(1);
    expect(add(emptyPlanDoc(), draft({ day: "2026-10-01", startMinute: 1380, endMinute: 1440 })).notes).toHaveLength(1);
  });

  test("adding the same note twice keeps one, and a resent add doesn't undo an edit", () => {
    const added = add(emptyPlanDoc());
    expect(add(added)).toBe(added);
    const edited = applyPlanChange(added, { op: "editNote", note: draft({ text: "inbox, then X" }) }, TODAY, "2026-11-04T20:05:00.000Z");
    expect(add(edited).notes).toEqual(edited.notes);
    expect(edited.notes[0]).toMatchObject({ text: "inbox, then X", createdAt: NOW, updatedAt: "2026-11-04T20:05:00.000Z" });
  });

  test("editing converges, editing a deleted note is refused, and deleting twice is harmless", () => {
    const added = add(emptyPlanDoc());
    const edit = { op: "editNote", note: draft({ startMinute: 570 }) } as const;
    expect(applyPlanChange(applyPlanChange(added, edit, TODAY, NOW), edit, TODAY, NOW)).toEqual(applyPlanChange(added, edit, TODAY, NOW));
    const deleted = applyPlanChange(added, { op: "deleteNote", id: "n1" }, TODAY, NOW);
    expect(deleted.notes).toEqual([]);
    expect(applyPlanChange(deleted, { op: "deleteNote", id: "n1" }, TODAY, NOW)).toBe(deleted);
    expect(() => applyPlanChange(deleted, edit, TODAY, NOW)).toThrow("That note is gone.");
  });

  test("a block link is kept only for a block on the note's day, and the note saves either way", () => {
    const doc = withBlocks(block({ id: "outreach" }), block({ id: "tomorrow", day: TOMORROW }));
    expect(add(doc, draft({ blockId: "outreach" })).notes[0].blockId).toBe("outreach");
    expect(add(doc, draft({ blockId: "tomorrow" })).notes[0]).not.toHaveProperty("blockId");
    expect(add(doc, draft({ blockId: "gone" })).notes[0]).not.toHaveProperty("blockId");
  });

  test.each([
    [{ startMinute: 630, endMinute: 630 }],
    [{ startMinute: -5 }],
    [{ endMinute: 1441 }],
    [{ startMinute: 10.5 }],
    [{ text: "x".repeat(2001) }],
    [{ text: "   ", tag: undefined }],
    [{ tag: "nap" }],
    [{ day: "today" }],
    [{ id: "" }],
  ])("parsing refuses a malformed note %j", (over) => {
    expect(() => parsePlanChange({ op: "addNote", note: { ...draft(), ...over } })).toThrow(TypeError);
  });

  test("parsing trims text and treats a null tag or block as none; a tag alone is a note", () => {
    expect(parsePlanChange({ op: "editNote", note: { ...draft(), text: "  ok  ", tag: null, blockId: null, extra: 1 } })).toEqual({
      op: "editNote", note: { id: "n1", day: TODAY, startMinute: 580, endMinute: 630, text: "ok" },
    });
    expect(parsePlanChange({ op: "addNote", note: draft({ text: "" }) })).toMatchObject({ note: { text: "", tag: "drift" } });
  });

  test("a document saved before notes existed reads with none, and notes round-trip", () => {
    const legacy = JSON.parse(JSON.stringify(withBlocks(block())));
    delete legacy.notes;
    expect(parsePlanDoc(legacy)).toEqual(withBlocks(block()));
    const doc = add(emptyPlanDoc());
    expect(parsePlanDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });

  test("the evening prompt carries the day's notes, bounded, and only that day's", () => {
    let doc = withBlocks(block({ id: "outreach", title: "Outreach" }));
    doc = add(doc, draft({ blockId: "outreach", tag: "work", text: "sent 12 emails, 2 replies" }));
    doc = add(doc, draft({ id: "n2", startMinute: 700, endMinute: 730, text: "y".repeat(1200) }));
    doc = add(doc, draft({ id: "old", day: YESTERDAY, text: "yesterday's note" }));
    const prompt = voicePrompt(doc, TODAY, TOMORROW);
    expect(prompt).toContain("09:40-10:30 [work] (block: Outreach) sent 12 emails, 2 replies");
    expect(prompt).toContain("don't ask the owner to explain them again");
    expect(prompt).not.toContain("y".repeat(400));
    expect(prompt).not.toContain("yesterday's note");
    expect(voicePrompt(emptyPlanDoc(), TODAY, TOMORROW)).not.toContain("Notes the owner wrote");
  });
});

describe("the timelapse starts itself", () => {
  const auto = (doc: PlanDoc, today = TODAY) => applyPlanChange(doc, { op: "timelapse", action: "auto" }, today, NOW);

  test("the day's first check-in starts it", () => {
    expect(timelapseStatus(auto(emptyPlanDoc()), TODAY)).toMatchObject({ running: true, ended: false });
  });

  test("once ended, later check-ins don't restart it the same day", () => {
    const ended = applyPlanChange(auto(emptyPlanDoc()), { op: "timelapse", action: "stop" }, TODAY, NOW);
    expect(timelapseStatus(auto(ended), TODAY)).toMatchObject({ running: false, ended: true });
  });

  test("but pressing Start again can, and the next day starts fresh", () => {
    const ended = applyPlanChange(auto(emptyPlanDoc()), { op: "timelapse", action: "stop" }, TODAY, NOW);
    expect(timelapseStatus(applyPlanChange(ended, { op: "timelapse", action: "start" }, TODAY, NOW), TODAY).running).toBe(true);
    expect(timelapseStatus(auto(ended, "2026-11-05"), "2026-11-05")).toMatchObject({ running: true, ended: false });
  });

  test("a later check-in doesn't move the start time", () => {
    const first = auto(emptyPlanDoc());
    const again = applyPlanChange(first, { op: "timelapse", action: "auto" }, TODAY, "2026-11-04T23:00:00.000Z");
    expect(again.timelapse?.startedAt).toBe(NOW);
  });
});
