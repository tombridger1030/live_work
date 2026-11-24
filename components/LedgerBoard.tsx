"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { scoreWeights, type LedgerData, type LedgerDay } from "@/lib/ledger";
import { ClockInRecordCard } from "@/components/ClockIn";
import { clockInLabel, clockInTone, TARGET_LABELS } from "@/lib/ledger-ui";
import { shiftDay } from "@/lib/time";
import { cn } from "@/lib/utils";

/** The last day of the current two-month push; the grid always runs through it. */
const PUSH_END_DAY = "2027-01-03";
const WEEKDAY_ROW_LABELS = ["M", "", "W", "", "F", "", "S"];
const HEAT_FULL_WEEKEND_HOURS = 10;

const HEAT_CLASSES = ["bg-white/[0.04]", "bg-teal-950", "bg-teal-800", "bg-teal-600", "bg-teal-300"];

/** 0 to 4. Scored days use their score; weekends aren't scored, so they use hours. */
function heatLevel(day: LedgerDay): number {
  const value = day.dailyValue ?? (day.creditedHours / HEAT_FULL_WEEKEND_HOURS) * 100;
  if (value <= 0) return 0;
  return Math.min(4, Math.ceil(value / 25));
}

function formatHours(hours: number): string {
  return String(Number(hours.toFixed(1)));
}

function Stat({ label, value, of, pct }: { label: string; value: string; of: string; pct: number | null }) {
  return (
    <div>
      <p className="text-[11px] uppercase tracking-[0.12em] text-zinc-500">{label}</p>
      <p className="mt-0.5 font-mono text-xl tabular-nums text-zinc-50">
        {value} <span className="text-xs text-zinc-500">{of}</span>
      </p>
      {pct === null ? null : (
        <div className="mt-1.5 h-1 overflow-hidden rounded-sm bg-white/[0.08]">
          <div className="h-full rounded-sm bg-teal-400" style={{ width: `${Math.min(100, pct * 100)}%` }} />
        </div>
      )}
    </div>
  );
}

function DayPanel({ day, onEdit }: { day: LedgerDay; onEdit: () => void }) {
  const weights = scoreWeights(day.day);
  return (
    <section className="flex min-w-0 flex-col rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
      <p className="text-sm font-medium text-zinc-100">{day.weekdayLabel}, {day.label}</p>
      {day.dailyValue === null ? (
        <p className="mt-2 font-mono text-3xl tabular-nums text-zinc-50">
          {formatHours(day.creditedHours)} <span className="text-sm text-zinc-500">h, not scored</span>
        </p>
      ) : (
        <p className="mt-2 font-mono text-3xl tabular-nums text-zinc-50">
          {day.dailyValue} <span className="text-sm text-zinc-500">/ 100</span>
        </p>
      )}
      <dl className="mt-3 space-y-2 text-xs">
        {day.scoreParts ? (
          <>
            <div className="flex justify-between gap-2"><dt className="text-zinc-400">Outreach</dt><dd className="font-mono tabular-nums text-zinc-100">{day.scoreParts.goals} of {weights.goals}</dd></div>
            {weights.code > 0 ? <div className="flex justify-between gap-2"><dt className="text-zinc-400">Code</dt><dd className="font-mono tabular-nums text-zinc-100">{day.scoreParts.code ?? 0} of {weights.code}</dd></div> : null}
            <div className="flex justify-between gap-2"><dt className="text-zinc-400">Hours</dt><dd className="font-mono tabular-nums text-zinc-100">{day.scoreParts.hours} of {weights.hours}</dd></div>
          </>
        ) : null}
        {day.clockIn ? (
          <div className="flex justify-between gap-2"><dt className="text-zinc-400">Clock-in</dt><dd className={cn("font-mono tabular-nums", clockInTone(day.clockIn).text)}>{clockInLabel(day.clockIn)}{day.clockIn.offense ? " · offense" : ""}</dd></div>
        ) : null}
        <div className="flex justify-between gap-2"><dt className="text-zinc-400">At desk</dt><dd className="font-mono tabular-nums text-zinc-100">{formatHours(day.creditedHours)} h</dd></div>
        <div className="flex justify-between gap-2"><dt className="text-zinc-400">Merged PRs</dt><dd className="font-mono tabular-nums text-zinc-100">{day.merges}</dd></div>
      </dl>
      <Button variant="outline" size="sm" className="mt-auto" onClick={onEdit}>Edit this day</Button>
    </section>
  );
}

function HoursPerWeek({ weeks, goal }: { weeks: { label: string; hours: number }[]; goal: number }) {
  const width = 320;
  const height = 56;
  const top = Math.max(goal, ...weeks.map((week) => week.hours)) * 1.05;
  const y = (hours: number) => height - (hours / top) * height;
  const x = (index: number) => (weeks.length < 2 ? 0 : (index / (weeks.length - 1)) * width);
  return (
    <section className="min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium text-zinc-100">Hours per week</h2>
        <p className="text-xs text-zinc-500">Dashed line: {goal} h goal</p>
      </div>
      {weeks.length === 0 ? (
        <p className="mt-3 text-xs text-zinc-500">Nothing logged yet.</p>
      ) : (
        <svg role="img" aria-label={`Hours per week, latest ${weeks.at(-1)?.hours.toFixed(1)} against a ${goal} hour goal`} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="mt-2 h-14 w-full overflow-visible">
          <line x1="0" x2={width} y1={y(goal)} y2={y(goal)} stroke="rgba(255,255,255,.35)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
          <polyline fill="none" stroke="#2dd4bf" strokeWidth="1.5" vectorEffect="non-scaling-stroke" points={weeks.map((week, index) => `${x(index)},${y(week.hours)}`).join(" ")} />
          {weeks.map((week, index) => (
            <circle key={week.label} cx={x(index)} cy={y(week.hours)} r="6" fill="transparent"><title>{`Week of ${week.label}: ${week.hours.toFixed(1)} h`}</title></circle>
          ))}
        </svg>
      )}
    </section>
  );
}

/**
 * The Ledger on one screen: this week's numbers, every day through the push as a
 * heat grid with one day explained beside it, then today's outreach targets and
 * weekly hours. Hovering a square explains it; clicking opens that day to edit.
 * Drafts belong to the caller, so `data` here already includes unsaved edits.
 */
export function LedgerBoard({ data, onOpenDay }: {
  data: LedgerData;
  onOpenDay: (day: string) => void;
}) {
  const [focusDay, setFocusDay] = useState(data.today);
  const days = new Map(data.days.map((day) => [day.day, day]));
  const elapsedWeeks = data.weeks.filter((week) => week.days.some((day) => day.inRange));
  const firstMonday = elapsedWeeks[0]?.weekStart ?? data.startDay;
  const columns: string[][] = [];
  for (let monday = firstMonday; monday <= PUSH_END_DAY; monday = shiftDay(monday, 7)) {
    columns.push(Array.from({ length: 7 }, (_, offset) => shiftDay(monday, offset)));
  }

  const week = data.weeks.find((candidate) => candidate.days.some((day) => day.day === data.today)) ?? data.weeks.at(-1);
  const today = days.get(data.today);
  const focused = days.get(focusDay) ?? today;
  const worked = data.days.filter((day) => day.inRange && day.creditedHours > 0);
  const inRange = data.days.filter((day) => day.inRange);
  const bestDay = Math.max(0, ...worked.map((day) => day.creditedHours));
  const bestWeek = Math.max(0, ...elapsedWeeks.map((candidate) => candidate.creditedHours));

  // Today's four outreach targets, as sent (not capped at the goal). Days
  // before the targets show the counts alone.
  const targets = today?.sends && !("outreach" in today.sends) ? today.sends : null;
  const outreachToday = today
    ? [
        { label: TARGET_LABELS.emails, value: today.emailsSent, goal: targets?.emails.required, owed: false },
        { label: TARGET_LABELS.connectionRequests, value: today.connectionRequests, goal: targets?.connectionRequests.required, owed: false },
        { label: TARGET_LABELS.acceptFollowUps, value: today.linkedinMessages, goal: targets?.acceptFollowUps.required, owed: true },
        { label: TARGET_LABELS.warmReachouts, value: today.warmReachouts, goal: targets?.warmReachouts.required, owed: false },
      ]
    : [];

  const requests = week?.counts.connectionRequests ?? 0;
  const requestsGoal = week && week.goal.outreach.kind !== "touches" ? week.goal.outreach.connectionRequests : null;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-x-6 gap-y-3 px-1 sm:grid-cols-4">
        <Stat label="Hours" value={formatHours(week?.creditedHours ?? 0)} of={`/ ${week?.goal.hours ?? 0}`} pct={week ? week.creditedHours / week.goal.hours : 0} />
        <Stat label="Requests" value={String(requests)} of={requestsGoal === null ? "" : `/ ${requestsGoal}`} pct={requestsGoal ? requests / requestsGoal : null} />
        <Stat label="Commits" value={String(week?.commits ?? 0)} of="this week" pct={null} />
        <Stat label="Today" value={formatHours(today?.creditedHours ?? 0)} of={today?.targets ? `/ ${formatHours(today.targets.hours)} h` : "h"} pct={today?.targets ? today.creditedHours / today.targets.hours : null} />
      </div>

      <ClockInRecordCard data={data} />

      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_260px]">
        <section className="min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
          <h2 className="mb-2 text-sm font-medium text-zinc-100">Every day, through Jan 3</h2>
          <div className="overflow-x-auto">
            <div className="flex w-max gap-1">
              <div className="grid grid-rows-7 gap-1 pr-1">
                {WEEKDAY_ROW_LABELS.map((label, index) => (
                  <span key={index} className="flex size-6 items-center text-[10px] text-zinc-600">{label}</span>
                ))}
              </div>
              {columns.map((column) => (
                <div key={column[0]} className="grid grid-rows-7 gap-1">
                  {column.map((key) => {
                    const day = days.get(key);
                    if (!day || !day.inRange) {
                      return <span key={key} aria-hidden className="size-6 rounded-[5px] border border-white/[0.05]" />;
                    }
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-label={`${day.weekdayLabel} ${day.label}, ${day.dailyValue === null ? `${formatHours(day.creditedHours)} hours` : `score ${day.dailyValue}`}${day.clockIn ? `, ${clockInLabel(day.clockIn)}` : ""}. Open to edit.`}
                        onMouseEnter={() => setFocusDay(key)}
                        onFocus={() => setFocusDay(key)}
                        onClick={() => onOpenDay(key)}
                        className={cn(
                          "relative size-6 rounded-[5px] outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-white",
                          HEAT_CLASSES[heatLevel(day)],
                          key === focused?.day && "ring-1 ring-white",
                        )}
                      >
                        {day.clockIn ? (
                          <span aria-hidden className={cn("absolute right-0.5 top-0.5 size-1.5 rounded-full", clockInTone(day.clockIn).dot)} />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
          <p className="mt-3 text-xs text-zinc-400">
            <span className="font-mono tabular-nums text-zinc-100">{worked.length}</span> of <span className="font-mono tabular-nums text-zinc-100">{inRange.length}</span> days worked
            <span className="ml-4">Best week <span className="font-mono tabular-nums text-zinc-100">{formatHours(bestWeek)} h</span></span>
            <span className="ml-4">Best day <span className="font-mono tabular-nums text-zinc-100">{formatHours(bestDay)} h</span></span>
          </p>
        </section>
        {focused ? <DayPanel day={focused} onEdit={() => onOpenDay(focused.day)} /> : null}
      </div>

      <div className="grid gap-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <section className="min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
          <h2 className="text-sm font-medium text-zinc-100">Outreach today</h2>
          <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-3">
            {outreachToday.map((line) => (
              <Stat
                key={line.label}
                label={line.label}
                value={String(line.value)}
                of={line.goal === undefined ? "" : `/ ${line.goal}${line.owed ? " owed" : ""}`}
                pct={line.goal === undefined ? null : line.goal > 0 ? line.value / line.goal : 1}
              />
            ))}
          </div>
        </section>
        <HoursPerWeek
          weeks={elapsedWeeks.map((candidate) => ({ label: candidate.label, hours: candidate.creditedHours }))}
          goal={week?.goal.hours ?? 0}
        />
      </div>
    </div>
  );
}
