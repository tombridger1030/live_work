import type { ReactNode } from "react";
import { youtubeModeParts, type DayActivityDigest, type NotablePattern } from "@/lib/activity-digest";
import { formatClock } from "@/lib/plan";
import { cn } from "@/lib/utils";

const SHOWN_SPANS = 8;
const SHOWN_TIMES = 6;

function duration(minutes: number): string {
  const whole = Math.round(minutes);
  if (whole < 1) return minutes > 0 ? "<1m" : "0m";
  return whole < 60 ? `${whole}m` : `${Math.floor(whole / 60)}h ${String(whole % 60).padStart(2, "0")}m`;
}

const PATTERN_LABELS: Record<NotablePattern["kind"], string> = {
  short_audio_switch: "Short switches to audio",
  search_lookup: "Searches",
  feed_scroll: "Feed spans, 5m+ without typing",
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-xs text-zinc-500">{title}</p>
      {children}
    </div>
  );
}

function Row({ name, detail, value, muted = false }: { name: string; detail?: string; value: string; muted?: boolean }) {
  return (
    <li className="flex items-baseline justify-between gap-3">
      <span className="min-w-0 truncate text-zinc-100">
        {name}
        {detail ? <span className="text-zinc-500"> {detail}</span> : null}
      </span>
      <span className={cn("shrink-0 font-mono tabular-nums", muted ? "text-zinc-600" : "text-zinc-400")}>{value}</span>
    </li>
  );
}

const YOUTUBE_MODES = [
  ["listening", "Listening"],
  ["watching", "Watching"],
] as const;

/**
 * What the Mac saw on `day`, beside the brain dump, as plain facts: where the
 * time went, the rhythm, and the stretches at the desk away from the keyboard,
 * so the owner can say what those were (phone, paper, a call) in the note below.
 */
export function ActivityDigestCard({ digest }: { digest: DayActivityDigest | null }) {
  if (!digest) {
    return (
      <section className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4 text-xs leading-5 text-zinc-500">
        No activity from the Mac for this day. It appears here within five minutes once the Mac is recording.
      </section>
    );
  }
  const spans = digest.offMacAtDeskSpans;
  const { switchesPerHour, medianStretchMinutes, longestStretchMinutes } = digest.fragmentation;
  const byKind = digest.youtube;
  const youtube = byKind
    ? YOUTUBE_MODES.flatMap(([mode, name]) => {
      const parts = youtubeModeParts(byKind[mode]);
      return parts ? [{ name, ...parts }] : [];
    })
    : [];
  return (
    <section aria-label="Activity on the Mac" className="space-y-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4 text-sm">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-medium text-zinc-100">On the Mac</h2>
        <span className="font-mono text-xs tabular-nums text-zinc-400">{duration(digest.trackedMinutes)}</span>
      </div>

      <Section title="At desk, off Mac">
        {!digest.presenceAvailable ? (
          <p className="text-xs leading-5 text-zinc-500">The webcam's check-ins didn't load, so these aren't shown.</p>
        ) : spans.length === 0 ? (
          <p className="text-xs text-zinc-500">None.</p>
        ) : (
          <ul className="space-y-0.5 text-xs">
            {spans.slice(0, SHOWN_SPANS).map((span) => (
              <Row
                key={span.start}
                name={`${formatClock(span.start)} to ${formatClock(span.end)}`}
                detail={span.audioPlaying ? "audio on" : undefined}
                value={duration(span.end - span.start)}
              />
            ))}
            {spans.length > SHOWN_SPANS ? <li className="text-zinc-500">{spans.length - SHOWN_SPANS} more</li> : null}
          </ul>
        )}
      </Section>

      {digest.foregroundByApp.length > 0 ? (
        <Section title="Apps">
          <ul className="space-y-0.5 text-xs">
            {digest.foregroundByApp.map((app) => (
              <Row key={app.app} name={app.app} value={duration(app.minutes)} />
            ))}
          </ul>
        </Section>
      ) : null}

      {digest.foregroundByDomain.length > 0 ? (
        <Section title="Sites">
          <ul className="space-y-0.5 text-xs">
            {digest.foregroundByDomain.map((site) => (
              <Row
                key={site.domain}
                name={site.domain}
                detail={site.searchQueriesCount > 0 ? `${site.searchQueriesCount} ${site.searchQueriesCount === 1 ? "search" : "searches"}` : undefined}
                value={site.minutes > 0 ? duration(site.minutes) : `${site.visits} visits`}
                muted={site.minutes === 0}
              />
            ))}
          </ul>
        </Section>
      ) : null}

      {youtube.length > 0 ? (
        <Section title="YouTube, by the video's kind">
          <ul className="space-y-0.5 text-xs">
            {youtube.map((mode) => (
              <Row key={mode.name} name={mode.name} detail={mode.kinds} value={duration(mode.minutes)} />
            ))}
          </ul>
        </Section>
      ) : null}

      {digest.gitReposTouched.length > 0 ? (
        <Section title="Repos changed">
          <ul className="space-y-0.5 text-xs">
            {digest.gitReposTouched.map((repo) => (
              <Row key={repo.repo} name={repo.repo} detail={repo.branch} value={`${repo.pulseCount} ${repo.pulseCount === 1 ? "change" : "changes"}`} />
            ))}
          </ul>
        </Section>
      ) : null}

      {digest.trackedMinutes > 0 ? (
        <Section title="Rhythm">
          <dl className="grid grid-cols-3 gap-2 text-xs">
            {[
              ["switches/h", String(switchesPerHour)],
              ["median run", duration(medianStretchMinutes)],
              ["longest run", duration(longestStretchMinutes)],
            ].map(([term, value]) => (
              <div key={term} className="flex flex-col-reverse">
                <dt className="text-zinc-500">{term}</dt>
                <dd className="font-mono tabular-nums text-zinc-100">{value}</dd>
              </div>
            ))}
          </dl>
        </Section>
      ) : null}

      {digest.notablePatterns.length > 0 ? (
        <Section title="Patterns">
          <ul className="space-y-1 text-xs">
            {digest.notablePatterns.map((pattern) => (
              <li key={`${pattern.kind}/${pattern.source}`}>
                <span className="text-zinc-100">{PATTERN_LABELS[pattern.kind]}</span>
                <span className="text-zinc-500"> {pattern.source} · {pattern.count}</span>
                <span className="block font-mono tabular-nums text-zinc-500">
                  {pattern.at.slice(0, SHOWN_TIMES).map(formatClock).join(" ")}
                  {pattern.count > SHOWN_TIMES ? " …" : ""}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </section>
  );
}
