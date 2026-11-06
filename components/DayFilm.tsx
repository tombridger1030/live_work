"use client";

import { Download, Play } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

const FILM_API = "/api/plan/timelapse/film";

const filmUrl = (day: string, shape: "16x9" | "9x16", download = false) =>
  `${FILM_API}?day=${day}&shape=${shape}${download ? "&download=1" : ""}`;

function dayLabel(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/**
 * "Watch film" over the day's photo, for the owner only, once that day's timelapse
 * exists. Opens a player with downloads in both shapes and every other day's film.
 * Visitors get a 401 from the list and see nothing.
 */
export function DayFilm({ day }: { day: string }) {
  const [days, setDays] = useState<string[] | null>(null);
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState(day);

  useEffect(() => {
    let active = true;
    fetch(FILM_API, { cache: "no-store" })
      .then((response) =>
        response.ok ? (response.json() as Promise<{ days: string[] }>) : null,
      )
      .then((body) => {
        if (active && body) setDays(body.days);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [day]);

  if (!days?.includes(day)) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setPlaying(day);
          setOpen(true);
        }}
        className="absolute top-3 right-3 z-10 inline-flex items-center gap-1.5 rounded-full bg-black/60 px-3 py-1.5 text-xs font-medium text-zinc-100 backdrop-blur transition hover:bg-black/75 active:scale-[0.96]"
      >
        <Play className="size-3 fill-current" aria-hidden /> Watch film
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-3xl gap-3 sm:max-w-3xl">
          <DialogTitle className="text-sm font-medium">
            {dayLabel(playing)}
          </DialogTitle>
          <DialogDescription className="sr-only">
            Your timelapse for {dayLabel(playing)}
          </DialogDescription>
          <video
            key={playing}
            src={filmUrl(playing, "16x9")}
            controls
            autoPlay
            playsInline
            className="aspect-video w-full rounded-lg bg-black"
          />
          <div className="flex flex-wrap gap-2">
            <Button asChild size="sm" variant="outline">
              <a href={filmUrl(playing, "16x9", true)}>
                <Download aria-hidden /> Wide (16:9)
              </a>
            </Button>
            <Button asChild size="sm" variant="outline">
              <a href={filmUrl(playing, "9x16", true)}>
                <Download aria-hidden /> Tall for phones (9:16)
              </a>
            </Button>
          </div>
          {days.length > 1 ? (
            <div>
              <p className="mb-1.5 text-xs text-zinc-500">All films</p>
              <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                {days.map((other) => (
                  <button
                    key={other}
                    type="button"
                    aria-pressed={other === playing}
                    onClick={() => setPlaying(other)}
                    className={cn(
                      "rounded-md px-2 py-1 text-xs transition-colors",
                      other === playing
                        ? "bg-white/10 text-zinc-100"
                        : "text-zinc-500 hover:text-zinc-200",
                    )}
                  >
                    {dayLabel(other)}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
