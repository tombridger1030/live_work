"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityDigestCard } from "@/components/ActivityDigestCard";
import { DayNotes } from "@/components/DayNotes";
import { PlanCalendar, type CalendarColumn, type StaticBlock } from "@/components/PlanCalendar";
import { PlanOwnerGate } from "@/components/PlanOwnerGate";
import { VoiceNote } from "@/components/VoiceNote";
import { Button } from "@/components/ui/button";
import {
  applyPlanChange, dayLandingHours, formatClock, nextBlock, notesForDay, PLAN_SNAP_MINUTES, wakeTime, weekDays,
  type PlanBlock, type PlanChange, type PlanDoc,
} from "@/lib/plan";
import { WEEKLY_HOURS_TARGET } from "@/lib/ledger";
import { assembleActuals, loggedSittings } from "@/lib/plan-actuals";
import type { PlanPageData } from "@/lib/plan-server";
import { shiftDay } from "@/lib/time";
import { cn } from "@/lib/utils";

const ACTUALS_SNAP_MINUTES = 5;
const hoursLabel = (hours: number) => String(Number(hours.toFixed(1)));
const dayHead = (day: string) => {
  const date = new Date(`${day}T12:00:00Z`);
  return `${date.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })} ${date.getUTCDate()}`;
};
const workHours = (blocks: PlanBlock[]) => blocks.filter((block) => block.kind === "work").reduce((sum, block) => sum + block.end - block.start, 0) / 60;

function runClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * The owner's week and the day's review. Edits show immediately, and the server's
 * saved document then replaces them. Saves go one at a time so a quick move then
 * resize can't land out of order. A refused or failed save puts back what the
 * server last confirmed and says so; an expired session swaps in the unlock form.
 */
export function PlanPage({ data, initialView }: { data: PlanPageData; initialView: "week" | "evening" }) {
  const { today, weekStart, days: evidence } = data;
  const [doc, setDoc] = useState<PlanDoc>(data.doc);
  const confirmed = useRef<PlanDoc>(data.doc);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [problem, setProblem] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [view, setView] = useState(initialView);
  const [reviewDay, setReviewDay] = useState(today >= weekStart && today <= shiftDay(weekStart, 6) ? today : weekStart);
  const [now, setNow] = useState(() => new Date(data.nowIso));

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), doc.run ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [doc.run]);

  const nowMinutes = data.nowMinutes + Math.floor((now.getTime() - new Date(data.nowIso).getTime()) / 60_000);
  const days = useMemo(() => weekDays(weekStart), [weekStart]);

  function send(change: PlanChange) {
    setProblem(null);
    setDoc((current) => {
      try {
        return applyPlanChange(current, change, today, now.toISOString());
      } catch {
        return current;
      }
    });
    queue.current = queue.current.then(async () => {
      try {
        const response = await fetch("/api/plan", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(change),
        });
        if (response.status === 401) {
          setSessionExpired(true);
          return;
        }
        const body = (await response.json().catch(() => ({}))) as { doc?: PlanDoc; error?: string };
        if (!response.ok || !body.doc) throw new Error(body.error ?? "The plan could not be saved.");
        confirmed.current = body.doc;
        setDoc(body.doc);
      } catch (error) {
        setDoc(confirmed.current);
        setProblem(`${error instanceof Error ? error.message : "The plan could not be saved."} Your last change was undone.`);
      }
    });
  }

  if (sessionExpired) return <PlanOwnerGate />;

  const landing = days.reduce((sum, day) => sum + dayLandingHours(doc, day, today, nowMinutes, evidence[day]?.loggedHours ?? 0), 0);

  const weekColumns: CalendarColumn[] = days.map((day) => {
    const logged = evidence[day]?.loggedHours ?? 0;
    const hours = dayLandingHours(doc, day, today, nowMinutes, logged);
    const wake = day > today ? wakeTime(doc, day) : null;
    const sittings: StaticBlock[] = loggedSittings(evidence[day]?.frames ?? []).map((sitting, index) => ({
      id: `log-${day}-${index}`,
      start: sitting.start,
      end: sitting.end,
      title: index === 0 ? `${hoursLabel(logged)} h logged` : "At desk",
      kind: "logged",
    }));
    return {
      day,
      key: day,
      locked: day < today,
      blocks: day < today ? [] : doc.blocks.filter((block) => block.day === day),
      staticBlocks: sittings,
      nowMinute: day === today ? nowMinutes : null,
      head: (
        <>
          <b className={cn("block font-medium", day === today && "text-teal-300")}>{dayHead(day)}</b>
          <span className="font-mono tabular-nums text-zinc-400">{hoursLabel(hours)} h</span>
          {wake !== null ? <span className="whitespace-nowrap text-zinc-500"> · up {formatClock(wake)}</span> : null}
        </>
      ),
    };
  });

  const corrected = doc.actuals[reviewDay];
  const planBlocks = doc.blocks.filter((block) => block.day === reviewDay);
  const actualBlocks = corrected ?? assembleActuals(reviewDay, planBlocks, evidence[reviewDay]?.frames ?? [], reviewDay === today ? nowMinutes : null);
  const driftMinutes = actualBlocks.filter((block) => block.kind === "drift").reduce((sum, block) => sum + block.end - block.start, 0);
  const planned = workHours(planBlocks);
  const happened = workHours(actualBlocks);
  const saveActuals = (blocks: PlanBlock[]) => send({ op: "setActuals", day: reviewDay, blocks });

  const eveningColumns: CalendarColumn[] = [
    {
      day: reviewDay,
      key: "plan",
      locked: true,
      blocks: [],
      staticBlocks: planBlocks.map((block) => ({ id: block.id, start: block.start, end: block.end, title: block.title, kind: block.kind })),
      head: <><b className="block font-medium">Plan</b><span className="font-mono tabular-nums text-zinc-400">{hoursLabel(planned)} h</span></>,
    },
    {
      day: reviewDay,
      key: "actual",
      locked: reviewDay > today,
      blocks: actualBlocks,
      nowMinute: reviewDay === today ? nowMinutes : null,
      head: <><b className="block font-medium">What happened</b><span className="font-mono tabular-nums text-zinc-400">{hoursLabel(happened)} h</span></>,
    },
  ];

  const running = doc.run ? doc.blocks.find((block) => block.id === doc.run?.blockId) ?? null : null;
  const upNext = nextBlock(doc, today, nowMinutes);
  const elapsedSeconds = doc.run ? (now.getTime() - new Date(doc.run.startedAt).getTime()) / 1000 : 0;
  const deadlineSeconds = running?.timer ? (running.end - running.start) * 60 : null;
  const overdue = deadlineSeconds !== null && elapsedSeconds > deadlineSeconds;
  const elapsedPastBlocks = days.filter((day) => day <= today);

  return (
    <main className="mx-auto max-w-5xl px-5 pb-16 pt-6">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            <span className="font-mono tabular-nums">{hoursLabel(landing)}</span> of {WEEKLY_HOURS_TARGET} h this week
          </h1>
          <div className="mt-1 flex items-center gap-1 text-sm text-zinc-400">
            <Link aria-label="Previous week" href={`/plan?week=${shiftDay(weekStart, -7)}`} className="rounded p-1 hover:bg-white/10 hover:text-zinc-100"><ChevronLeft className="size-4" /></Link>
            <span>{dayHead(days[0])} to {dayHead(days[6])}</span>
            <Link aria-label="Next week" href={`/plan?week=${shiftDay(weekStart, 7)}`} className="rounded p-1 hover:bg-white/10 hover:text-zinc-100"><ChevronRight className="size-4" /></Link>
          </div>
        </div>
        {running ? (
          <div className="flex items-center gap-3" role="status">
            <div className="text-right">
              <p className="max-w-64 truncate text-sm font-medium">{running.title}</p>
              <p className={cn("font-mono text-sm tabular-nums", overdue ? "text-rose-400" : "text-zinc-400")}>
                {deadlineSeconds === null
                  ? runClock(elapsedSeconds)
                  : overdue
                    ? `${runClock(elapsedSeconds - deadlineSeconds)} over`
                    : `${runClock(deadlineSeconds - elapsedSeconds)} left`}
              </p>
            </div>
            <Button variant="outline" onClick={() => send({ op: "stop" })}>Stop</Button>
          </div>
        ) : (
          <Button disabled={!upNext} onClick={() => upNext && send({ op: "start", blockId: upNext.id })}>
            <span className="max-w-72 truncate">{upNext ? `Start: ${upNext.title}` : "Nothing planned today"}</span>
          </Button>
        )}
      </div>

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="View" className="flex gap-1 text-sm">
          {(["week", "evening"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={view === option}
              onClick={() => setView(option)}
              className={cn("min-h-8 rounded-md px-3 transition-colors", view === option ? "bg-white/10 text-zinc-100" : "text-zinc-500 hover:text-zinc-200")}
            >
              {option === "week" ? "Week" : "Evening recap"}
            </button>
          ))}
        </div>
        {view === "evening" ? (
          <div className="flex items-center gap-3 text-sm">
            <div role="group" aria-label="Day" className="flex gap-0.5">
              {elapsedPastBlocks.map((day) => (
                <button
                  key={day}
                  type="button"
                  aria-pressed={reviewDay === day}
                  onClick={() => setReviewDay(day)}
                  className={cn("min-h-8 rounded-md px-2 text-xs transition-colors", reviewDay === day ? "bg-white/10 text-zinc-100" : "text-zinc-500 hover:text-zinc-200")}
                >
                  {dayHead(day)}
                </button>
              ))}
            </div>
            {driftMinutes > 0 ? <span className="font-mono text-xs tabular-nums text-rose-300">{formatClock(driftMinutes)} drift</span> : null}
          </div>
        ) : null}
      </div>

      {problem ? <p role="alert" className="mb-3 text-sm text-rose-300">{problem}</p> : null}
      {data.evidenceUnavailable ? <p role="status" className="mb-3 text-sm text-amber-200">Desk history didn't load, so logged hours may be low. Your plan is safe.</p> : null}

      {view === "week" ? (
        <PlanCalendar
          columns={weekColumns}
          snap={PLAN_SNAP_MINUTES}
          kindsEditable={["work", "away"]}
          timersApply
          newBlockId={() => crypto.randomUUID()}
          onCommit={(block) => send({ op: "upsert", block })}
          onDelete={(block) => send({ op: "delete", id: block.id })}
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_300px]">
        <PlanCalendar
          key={reviewDay}
          columns={eveningColumns}
          snap={ACTUALS_SNAP_MINUTES}
          kindsEditable={["work", "away", "drift"]}
          timersApply={false}
          newBlockId={() => crypto.randomUUID()}
          onCommit={(block) => {
            const others = actualBlocks.filter((candidate) => candidate.id !== block.id);
            saveActuals([...others, block].sort((left, right) => left.start - right.start));
          }}
          onDelete={(block) => saveActuals(actualBlocks.filter((candidate) => candidate.id !== block.id))}
        />
        <div className="space-y-3">
          <ActivityDigestCard digest={data.activity[reviewDay] ?? null} />
          <DayNotes
            key={`day-notes-${reviewDay}`}
            day={reviewDay}
            nowMinute={reviewDay === today ? nowMinutes : null}
            notes={notesForDay(doc, reviewDay)}
            blocks={planBlocks}
            onChange={send}
          />
          <VoiceNote
            key={`note-${reviewDay}`}
            day={reviewDay}
            today={today}
            review={doc.reviews[reviewDay] ?? null}
            onSaved={(saved) => {
              confirmed.current = saved;
              setDoc(saved);
            }}
            onSetTomorrow={(day) => send({ op: "applyReview", day })}
          />
        </div>
        </div>
      )}

      <p className="mt-3 text-xs text-zinc-500">
        {view === "week"
          ? "Drag to move. Pull the bottom edge to resize. Drag on empty space to add a block."
          : <><span className="text-rose-300">Red</span> is away with nothing scheduled. If Tally got something wrong, drag or click it.</>}
      </p>
    </main>
  );
}
