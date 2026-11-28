"use client";

import { useEffect, useState } from "react";
import { AlarmClock } from "lucide-react";
import {
  CLOCK_IN_WEEKDAY_CAP,
  CLOCK_IN_WEEKEND_CAP,
  LATE_ALLOWANCE,
  LATE_WINDOW_DAYS,
  minuteOfClock,
  type ClockInMark,
} from "@/lib/clock-in";
import type { LedgerData } from "@/lib/ledger";
import { clockInLabel, clockInSentence, clockInTone, formatClock } from "@/lib/ledger-ui";
import { cn } from "@/lib/utils";

function minuteOfDayIn(timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date());
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0") % 24;
  return hour * 60 + Number(parts.find((part) => part.type === "minute")?.value ?? "0");
}

/**
 * True once the viewer's clock in `timeZone` is past `due`. Checked only after
 * hydration so the server render never disagrees with the client's.
 */
function usePastClockIn(timeZone: string | undefined, due: string): boolean {
  const [past, setPast] = useState(false);
  useEffect(() => {
    if (!timeZone) return;
    const sync = () => setPast(minuteOfDayIn(timeZone) > minuteOfClock(due));
    sync();
    const interval = window.setInterval(sync, 30_000);
    return () => window.clearInterval(interval);
  }, [timeZone, due]);
  return past;
}

/** One day's clock-in as a compact chip. Pass `timeZone` to turn a waiting today red after its deadline. */
export function ClockInChip({ mark, timeZone, className }: { mark: ClockInMark; timeZone?: string; className?: string }) {
  const past = usePastClockIn(mark.status === "waiting" ? timeZone : undefined, mark.due);
  const tone = clockInTone(mark, past);
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium", tone.chip, tone.text, className)}
      title={`Clock-in ${formatClock(mark.due)}: ${clockInSentence(mark)}`}
    >
      <AlarmClock className="size-3.5" aria-hidden />
      {clockInLabel(mark, past)}
    </span>
  );
}

/** The Ledger's clock-in row: today's mark, the rolling 30-day record, and the last 30 days as squares. */
export function ClockInRecordCard({ data }: { data: LedgerData }) {
  const record = data.clockIn;
  const todayMark = data.days.find((day) => day.day === data.today)?.clockIn ?? null;
  const recent = data.days.filter((day) => day.inRange && day.state !== "future").slice(-LATE_WINDOW_DAYS);
  const stats = [
    {
      label: `Late · ${LATE_WINDOW_DAYS}d`,
      value: String(record.lateInWindow),
      of: `/ ${LATE_ALLOWANCE} let slide`,
      tone: record.lateInWindow > LATE_ALLOWANCE ? "text-rose-300" : record.lateInWindow === LATE_ALLOWANCE ? "text-amber-200" : "text-zinc-50",
    },
    {
      label: `Offenses · ${LATE_WINDOW_DAYS}d`,
      value: String(record.offensesInWindow),
      of: record.noShowsInWindow > 0 ? `${record.noShowsInWindow} no-show` : "",
      tone: record.offensesInWindow > 0 ? "text-rose-300" : "text-zinc-50",
    },
    { label: "On time", value: String(record.onTimeStreak), of: "days running", tone: "text-zinc-50" },
  ];

  return (
    <section className="min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-zinc-100">Clock-in · first work block</h2>
        {todayMark ? <ClockInChip mark={todayMark} /> : null}
      </div>
      {data.today < record.since ? (
        <p className="mt-2 text-xs text-zinc-500">Tracking starts {record.since}.</p>
      ) : (
        <div className="mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-[auto_auto_auto_minmax(0,1fr)] sm:items-end">
          <div className="grid grid-cols-3 gap-x-6 sm:contents">
            {stats.map((stat) => (
              <div key={stat.label}>
                <p className="text-[11px] uppercase tracking-[0.12em] text-zinc-500">{stat.label}</p>
                <p className={cn("mt-0.5 font-mono text-xl tabular-nums", stat.tone)}>
                  {stat.value} <span className="text-xs text-zinc-500">{stat.of}</span>
                </p>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap justify-start gap-1 sm:justify-end" aria-label={`Clock-ins, last ${LATE_WINDOW_DAYS} days`}>
            {recent.map((day) => (
              <span
                key={day.day}
                title={`${day.weekdayLabel} ${day.label}: ${day.clockIn ? clockInSentence(day.clockIn) : "before clock-in tracking"}`}
                className={cn("size-3 rounded-[3px]", day.clockIn ? clockInTone(day.clockIn).dot : "bg-white/[0.05]")}
              />
            ))}
          </div>
        </div>
      )}
      <p className="mt-3 text-xs text-zinc-500">
        At the desk by the start of your first planned work block is on time, and never later than {formatClock(CLOCK_IN_WEEKDAY_CAP)} on weekdays or {formatClock(CLOCK_IN_WEEKEND_CAP)} on weekends. {LATE_ALLOWANCE} late clock-ins in any {LATE_WINDOW_DAYS} days are let slide; the next is an offense. A no-show always is.
      </p>
    </section>
  );
}
