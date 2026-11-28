"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatClock } from "@/lib/plan";

type Status = {
  running: boolean;
  confirmed: boolean;
  ended: boolean;
  startedMinutes: number | null;
};

/** How often to check, only while waiting for the Mac to confirm it's recording. */
const WAITING_POLL_MS = 5000;
/** How often to re-read otherwise, so the morning start or midnight's end shows up. */
const IDLE_POLL_MS = 60_000;

/**
 * The day's timelapse, shown to the owner at the top of every page. It starts itself
 * at the first check-in of the day, so before that there's nothing to press. It says
 * "Recording" only once the Mac has really taken a frame, so a Mac that's asleep or
 * has no camera reads as starting rather than as a film being made.
 */
export function TimelapseControl() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);
  const [justEnded, setJustEnded] = useState(false);

  const waiting = Boolean(status?.running && !status.confirmed);

  useEffect(() => {
    let active = true;
    const read = () =>
      fetch("/api/plan/timelapse")
        .then((response) =>
          response.ok ? (response.json() as Promise<Status>) : null,
        )
        .then((next) => {
          if (active && next) setStatus(next);
        })
        .catch(() => undefined);
    void read();
    const timer = setInterval(read, waiting ? WAITING_POLL_MS : IDLE_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [waiting]);

  async function send(action: "start" | "stop") {
    setBusy(true);
    setProblem(false);
    try {
      const response = await fetch("/api/plan/timelapse", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) throw new Error(String(response.status));
      setStatus((await response.json()) as Status);
      setJustEnded(action === "stop");
    } catch {
      setProblem(true);
    } finally {
      setBusy(false);
    }
  }

  if (!status) return null;
  return (
    <div className="ml-auto flex items-center gap-2 text-xs">
      {problem ? (
        <span role="alert" className="text-rose-300">
          Didn't save. Try again.
        </span>
      ) : null}
      {status.running ? (
        <>
          <span
            role="status"
            className="flex items-center gap-1.5 whitespace-nowrap text-zinc-300"
          >
            <span
              aria-hidden
              className={
                status.confirmed
                  ? "size-2 rounded-full bg-rose-500"
                  : "size-2 rounded-full bg-amber-400"
              }
            />
            {status.confirmed && status.startedMinutes !== null
              ? `Recording since ${formatClock(status.startedMinutes)}`
              : "Timelapse starting. Is your webcam plugged in?"}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void send("stop")}
          >
            End
          </Button>
        </>
      ) : status.ended ? (
        <>
          {justEnded ? (
            <span
              role="status"
              className="hidden whitespace-nowrap text-zinc-400 sm:inline"
            >
              Making your film. Watch it above today's photo.
            </span>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void send("start")}
          >
            Resume timelapse
          </Button>
        </>
      ) : (
        <span className="hidden whitespace-nowrap text-zinc-500 sm:inline">
          Timelapse starts when you sit down
        </span>
      )}
    </div>
  );
}
