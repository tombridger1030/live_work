"use client";

import { useRouter } from "next/navigation";
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { motion, useReducedMotion } from "motion/react";
import { X } from "lucide-react";
import { LedgerDayReport } from "@/components/LedgerDayReport";
import { LedgerBoard } from "@/components/LedgerBoard";
import { MirrorNotice, type MirrorView } from "@/components/MirrorNotice";
import { WeeklyGoalsEditor } from "@/components/WeeklyGoalsEditor";
import type { SaveState } from "@/components/LedgerDayReport";
import { Num } from "@/components/Num";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { clampDailyCount, type ManualCountField } from "@/lib/ledger-fields";
import {
  reassembleLedger,
  scoreWeights,
} from "@/lib/ledger";
import type { LedgerData, LedgerDayPatch } from "@/lib/ledger";
import { sendLines } from "@/lib/ledger-ui";
import {
  countsEmails,
} from "@/lib/outreach-pace";
import { cn } from "@/lib/utils";
import {
  motionTransition,
  traySpring,
} from "./MotionPrimitives";

export type LedgerProps = {
  data: LedgerData;
  /** Saved-copy context. Its presence selects the durable Vercel mutation path. */
  mirror?: MirrorView | null;
};

const SAVE_DEBOUNCE_MS = 360;

type CountDrafts = Record<string, Partial<Record<ManualCountField, number>>>;

const saveKey = (day: string, field: ManualCountField) => `${day}:${field}`;

// The Ledger: a compact, recent, week-grouped history. The grid stays in place,
// the selected day flips to its numbers, and a side/bottom report edits it.
export function Ledger({ data, mirror }: LedgerProps) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const prefersReducedMotion = useReducedMotion() ?? false;
  const [hydrated, setHydrated] = useState(false);
  // Reduced motion only after hydration, so the first client render matches the
  // server's (which can't read the media query), avoiding React #418.
  const reduceMotion = hydrated && prefersReducedMotion;
  const [selectedDay, setSelectedDay] = useState(data.today);
  const [trayOpen, setTrayOpen] = useState(false);
  const [goalsOpen, setGoalsOpen] = useState(false);
  // Unsaved counts per day. Drafts re-score through the same reassembly the
  // server uses, so the board, bars, and pipeline move the moment a count does.
  const [drafts, setDrafts] = useState<CountDrafts>({});
  const [saveStates, setSaveStates] = useState<Record<string, SaveState>>({});
  const [sessionRequired, setSessionRequired] = useState(false);
  const [isWide, setIsWide] = useState(false);
  const saveTimers = useRef<Record<string, number>>({});
  const pendingSaves = useRef<CountDrafts>({});

  useEffect(() => {
    const media = window.matchMedia("(min-width: 1280px)");
    const sync = () => setIsWide(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    setHydrated(true);
  }, []);

  useEffect(() => {
    const timers = saveTimers.current;
    return () => {
      Object.values(timers).forEach((timer) => window.clearTimeout(timer));
    };
  }, []);

  useEffect(() => {
    if (!data.days.some((day) => day.day === selectedDay)) {
      setSelectedDay(data.today);
      setTrayOpen(false);
    }
  }, [data.days, data.today, selectedDay]);

  // Quiet background refresh so live hours land without replaying the entrance.
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        startTransition(() => router.refresh());
      }
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [router, startTransition]);

  // After a save reconciles, drop each draft the server now agrees with so an
  // external change to the same day is no longer shadowed.
  useEffect(() => {
    setDrafts((current) => {
      let changed = false;
      const next: CountDrafts = {};
      for (const [day, fields] of Object.entries(current)) {
        const serverDay = data.days.find((entry) => entry.day === day);
        const kept: Partial<Record<ManualCountField, number>> = {};
        for (const [field, value] of Object.entries(fields) as [
          ManualCountField,
          number,
        ][]) {
          if (serverDay && serverDay[field] !== value) kept[field] = value;
          else changed = true;
        }
        if (Object.keys(kept).length > 0) next[day] = kept;
      }
      return changed ? next : current;
    });
  }, [data.days]);

  const view = useMemo(
    () =>
      Object.keys(drafts).length === 0
        ? data
        : reassembleLedger(data, drafts as Record<string, LedgerDayPatch>),
    [data, drafts],
  );
  const viewWeeks = view.weeks;
  const viewDayMap = useMemo(
    () => new Map(view.days.map((day) => [day.day, day])),
    [view.days],
  );

  const goalWeeks = useMemo(
    () =>
      viewWeeks
        .filter((week) => week.days.some((day) => day.inRange))
        .map((week) => ({
          weekStart: week.weekStart,
          label: week.label,
          goal: week.goal,
        })),
    [viewWeeks],
  );
  const selectedDayData = viewDayMap.get(selectedDay) ?? null;
  const selectedWeek =
    viewWeeks.find((week) =>
      week.days.some((day) => day.day === selectedDay),
    ) ?? null;
  const summaryWeek =
    viewWeeks.find((week) => week.days.some((day) => day.day === data.today)) ??
    viewWeeks[viewWeeks.length - 1] ??
    null;

  function beginDaySelection(day: string) {
    if (selectedDay === day && trayOpen) {
      setTrayOpen(false);
      return;
    }
    setSelectedDay(day);
    setTrayOpen(true);
  }

  async function postLedger(body: Record<string, unknown>) {
    const response = await fetch(
      mirror ? "/mirror-api/ledger" : "/api/ledger",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      if (response.status === 401) {
        setSessionRequired(true);
        throw new Error("AUTH_REQUIRED");
      }
      let message = "Could not save.";
      try {
        const payload = (await response.json()) as { error?: string };
        if (payload.error) {
          message = payload.error;
        }
      } catch {
        // Keep the generic message when the server response isn't JSON.
      }
      throw new Error(message);
    }
    startTransition(() => router.refresh());
  }

  async function authenticateOwner(secret: string) {
    const response = await fetch(
      mirror ? "/mirror-api/ledger/session" : "/api/ledger/session",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret }),
      },
    );
    if (!response.ok) {
      throw new Error(
        response.status === 429 ? "AUTH_RATE_LIMITED" : "AUTH_REJECTED",
      );
    }
    setSessionRequired(false);
  }

  function persistWeeklyGoal(
    weekStart: string,
    connectionRequests: number,
    hours: number,
  ) {
    return postLedger({
      weekStart,
      weeklyConnectionRequests: connectionRequests,
      weeklyHours: hours,
    });
  }

  function setFieldStates(
    day: string,
    fields: ManualCountField[],
    state: SaveState,
  ) {
    setSaveStates((current) => {
      const next = { ...current };
      for (const field of fields) next[saveKey(day, field)] = state;
      return next;
    });
  }

  // Edits to one day coalesce into a single debounced POST of every changed
  // count, so tapping three steppers sends one request, not three.
  async function flushDay(day: string) {
    const patch = pendingSaves.current[day] ?? {};
    delete pendingSaves.current[day];
    const fields = Object.keys(patch) as ManualCountField[];
    if (fields.length === 0) return;
    try {
      await postLedger({ day, ...patch });
      setFieldStates(day, fields, "idle");
    } catch {
      setFieldStates(day, fields, "error");
    }
  }

  function scheduleSave(day: string, field: ManualCountField, value: number) {
    pendingSaves.current[day] = {
      ...pendingSaves.current[day],
      [field]: value,
    };
    setFieldStates(day, [field], "saving");
    window.clearTimeout(saveTimers.current[day]);
    saveTimers.current[day] = window.setTimeout(
      () => void flushDay(day),
      SAVE_DEBOUNCE_MS,
    );
  }

  function handleCountChange(field: ManualCountField, nextValue: number) {
    if (!selectedDayData) {
      return;
    }
    const day = selectedDayData.day;
    const value = clampDailyCount(nextValue);
    setDrafts((current) => ({
      ...current,
      [day]: { ...current[day], [field]: value },
    }));
    scheduleSave(day, field, value);
  }

  function handleCountRetry(field: ManualCountField) {
    if (!selectedDayData) {
      return;
    }
    scheduleSave(selectedDayData.day, field, selectedDayData[field]);
  }

  const saveStateOf = (field: ManualCountField): SaveState =>
    selectedDayData
      ? (saveStates[saveKey(selectedDayData.day, field)] ?? "idle")
      : "idle";

  const dayReportPanel = selectedDayData ? (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between border-b border-white/[0.06] px-4 py-3">
        <div className="min-w-0">
          <p className="text-[11px] uppercase tracking-[0.14em] text-zinc-500">
            {selectedDayData.weekdayLabel} · {selectedDayData.label}
          </p>
          <div className="mt-1 flex items-end gap-2">
            <span className="text-xs text-zinc-500">
              {selectedDayData.dailyValue === null
                ? "Weekend · hours"
                : selectedDayData.hoursPace?.expectedHours !== null &&
                    selectedDayData.hoursPace
                  ? "Activity score · hours paced"
                  : "Activity score"}
            </span>
            <Num className="text-3xl font-semibold leading-none text-zinc-50">
              {selectedDayData.dailyValue === null
                ? selectedDayData.creditedHours.toFixed(1)
                : String(selectedDayData.dailyValue)}
            </Num>
          </div>
          {selectedDayData.scoreParts ? (
            <p className="mt-1.5 text-[11px] tabular-nums text-zinc-500">
              Outreach{" "}
              <span className="text-zinc-300">
                {selectedDayData.scoreParts.goals}
              </span>{" "}
              of {scoreWeights(selectedDayData.day).goals}
              {scoreWeights(selectedDayData.day).code > 0 ? (
                <>
                  {" · "}Code{" "}
                  <span className="text-zinc-300">
                    {selectedDayData.scoreParts.code ?? 0}
                  </span>{" "}
                  of {scoreWeights(selectedDayData.day).code}
                </>
              ) : null}
              {" · "}Hours{" "}
              <span className="text-zinc-300">
                {selectedDayData.scoreParts.hours}
              </span>{" "}
              of {scoreWeights(selectedDayData.day).hours}
            </p>
          ) : null}
          {selectedDayData.sends && selectedDayData.targets ? (
            <p className="mt-0.5 text-[11px] tabular-nums text-zinc-500">
              {sendLines(
                selectedDayData.sends,
                selectedDayData.targets.outreach,
              ).map(({ label, progress }, index) => (
                <Fragment key={label}>
                  {index > 0 ? " · " : null}
                  {label} <span className="text-zinc-300">{progress.done}</span>{" "}
                  of {progress.required}
                </Fragment>
              ))}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => setTrayOpen(false)}
          className="inline-flex size-10 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.03] text-zinc-400 transition-colors hover:border-white/[0.14] hover:text-zinc-100 active:scale-[0.96]"
          aria-label="Close day report"
        >
          <X className="size-4" />
        </button>
      </div>
      <div
        data-day-report-scroll
        className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-4 py-4 [scrollbar-gutter:stable]"
      >
        <LedgerDayReport
          sessionRequired={sessionRequired}
          onAuthenticate={authenticateOwner}
          day={selectedDayData}
          hoursPaceContext={view.hoursPaceContext}
          emailBonus={
            selectedWeek && !countsEmails(selectedWeek.goal.outreach)
              ? selectedWeek.emailBonus
              : null
          }
          saveStateOf={saveStateOf}
          onCountChange={handleCountChange}
          onCountRetry={handleCountRetry}
        />
      </div>
    </div>
  ) : null;

  return (
    <main className="mx-auto max-w-5xl px-5 py-4">
      <div className="space-y-3">
        {mirror ? (
          <MirrorNotice
            publishedAt={mirror.publishedAt}
            captureHealth={mirror.captureHealth}
            captureFreshness={mirror.captureFreshness}
            liveUrl={mirror.liveUrl}
          />
        ) : null}
        <LedgerBoard
          data={view}
          onOpenDay={beginDaySelection}
          onEditGoals={() => setGoalsOpen((open) => !open)}
        />
        {summaryWeek && goalsOpen ? (
          <div id="weekly-goals-editor">
            <WeeklyGoalsEditor
              weeks={goalWeeks}
              initialWeekStart={summaryWeek.weekStart}
              sessionRequired={sessionRequired}
              onSave={persistWeeklyGoal}
              onAuthenticate={authenticateOwner}
            />
          </div>
        ) : null}
      </div>

      <Sheet
        open={trayOpen && Boolean(selectedDayData)}
        onOpenChange={setTrayOpen}
      >
        {dayReportPanel ? (
          <SheetContent
            side={isWide ? "right" : "bottom"}
            showCloseButton={false}
            className={cn(
              "border-white/[0.08] bg-zinc-950/96 p-0 text-zinc-100 backdrop-blur-xl",
              isWide
                ? "w-full sm:max-w-[440px]"
                : "h-[min(76vh,620px)] w-full rounded-t-[28px] rounded-b-none",
            )}
          >
            <motion.div
              initial={
                reduceMotion
                  ? false
                  : isWide
                    ? { opacity: 0, x: 24 }
                    : { opacity: 0, y: 24 }
              }
              animate={{ opacity: 1, x: 0, y: 0 }}
              transition={motionTransition(reduceMotion, traySpring)}
              className="h-full min-h-0"
            >
              <SheetTitle className="sr-only">Day report</SheetTitle>
              {dayReportPanel}
            </motion.div>
          </SheetContent>
        ) : null}
      </Sheet>
    </main>
  );
}
