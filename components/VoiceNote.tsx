"use client";

import { Mic, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatClock, type PlanDoc, type VoiceReview } from "@/lib/plan";

const MAX_SECONDS = 180;
const SAMPLE_RATE = 12_000;
const WAIT_POLL_MS = 3000;
const WAIT_FOR_MAC_MS = 5 * 60_000;

/** A mono 16-bit WAV at 12 kHz: every browser can make it and the model can read it. */
async function toWav(recording: Blob): Promise<Blob> {
  const context = new AudioContext();
  const decoded = await context.decodeAudioData(await recording.arrayBuffer());
  await context.close();
  const offline = new OfflineAudioContext(
    1,
    Math.ceil(decoded.duration * SAMPLE_RATE),
    SAMPLE_RATE,
  );
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const samples = (await offline.startRendering()).getChannelData(0);
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const tag = (at: number, value: string) =>
    [...value].forEach((char, index) =>
      view.setUint8(at + index, char.charCodeAt(0)),
    );
  tag(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) =>
    view.setInt16(
      44 + index * 2,
      Math.max(-1, Math.min(1, sample)) * 0x7fff,
      true,
    ),
  );
  return new Blob([view], { type: "audio/wav" });
}

/**
 * The evening voice note: talk, read back what Tally took from it, and set tomorrow.
 * Tomorrow's blocks are only a draft until Set tomorrow is pressed. After that they're
 * ordinary blocks, to drag like any other.
 */
export function VoiceNote({
  review,
  onSaved,
  onSetTomorrow,
}: {
  review: VoiceReview | null;
  onSaved: (doc: PlanDoc) => void;
  onSetTomorrow: (day: string) => void;
}) {
  const [state, setState] = useState<"idle" | "recording" | "thinking">("idle");
  const [seconds, setSeconds] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);

  useEffect(() => {
    if (state !== "recording") return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      setSeconds(elapsed);
      if (elapsed >= MAX_SECONDS) recorder.current?.stop();
    }, 500);
    return () => clearInterval(timer);
  }, [state]);

  useEffect(
    () => () => {
      if (recorder.current?.state === "recording") recorder.current.stop();
    },
    [],
  );

  /** Watches for the note the Mac sends back. If the page closes first, it's there next time. */
  async function waitForMac() {
    const startedAt = Date.now();
    while (Date.now() - startedAt < WAIT_FOR_MAC_MS) {
      await new Promise((done) => setTimeout(done, WAIT_POLL_MS));
      const response = await fetch("/api/plan/voice");
      if (!response.ok) continue;
      const { doc } = (await response.json()) as { doc: PlanDoc };
      if (!doc.voiceJob) {
        onSaved(doc);
        return;
      }
      if (doc.voiceJob.failed) {
        onSaved(doc);
        throw new Error(
          "Your Mac couldn't make out that recording. Try again.",
        );
      }
    }
    throw new Error(
      "Your Mac hasn't picked this up yet. It's saved, and the note appears here once your Mac is awake.",
    );
  }

  async function send(recording: Blob) {
    setState("thinking");
    try {
      const response = await fetch("/api/plan/voice", {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: await toWav(recording),
      });
      const body = (await response.json().catch(() => ({}))) as {
        doc?: PlanDoc;
        error?: string;
      };
      if (!response.ok || !body.doc)
        throw new Error(body.error ?? "That didn't save. Try again.");
      onSaved(body.doc);
      await waitForMac();
    } catch (error) {
      setProblem(
        error instanceof Error ? error.message : "That didn't save. Try again.",
      );
    } finally {
      setState("idle");
    }
  }

  async function start() {
    setProblem(null);
    setSeconds(0);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks: Blob[] = [];
      const next = new MediaRecorder(stream);
      next.ondataavailable = (event) => chunks.push(event.data);
      next.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        void send(new Blob(chunks, { type: next.mimeType }));
      };
      next.start();
      recorder.current = next;
      setState("recording");
    } catch {
      setProblem(
        "Tally needs your microphone. Allow it for this site, then try again.",
      );
    }
  }

  return (
    <section className="space-y-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4 text-sm">
      {state === "recording" ? (
        <Button
          variant="outline"
          className="w-full"
          onClick={() => recorder.current?.stop()}
        >
          <Square className="size-3.5" aria-hidden /> Stop{" "}
          <span className="font-mono tabular-nums">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
          </span>
        </Button>
      ) : (
        <Button
          className="w-full"
          disabled={state === "thinking"}
          onClick={() => void start()}
        >
          <Mic className="size-3.5" aria-hidden />{" "}
          {state === "thinking"
            ? "Transcribing on your Mac…"
            : review
              ? "Talk again"
              : "Talk through your day"}
        </Button>
      )}
      {problem ? (
        <p role="alert" className="text-xs text-rose-300">
          {problem}
        </p>
      ) : null}
      {review ? (
        <div className="space-y-3">
          <p className="text-xs leading-5 text-zinc-400">
            "{review.transcript}"
          </p>
          {review.wentWrong ? (
            <div>
              <p className="text-xs text-zinc-500">What went wrong</p>
              <p className="text-zinc-100">{review.wentWrong}</p>
            </div>
          ) : null}
          {review.changesTomorrow ? (
            <div>
              <p className="text-xs text-zinc-500">What changes tomorrow</p>
              <p className="text-zinc-100">{review.changesTomorrow}</p>
            </div>
          ) : null}
          {!review.planned ? (
            <p className="text-xs leading-5 text-amber-200/80">
              Your words are saved. Drafting tomorrow from them needs a local AI
              model, which isn't installed on your Mac yet.
            </p>
          ) : null}
          {review.proposals.length > 0 ? (
            <div>
              <p className="mb-1 text-xs text-zinc-500">Tomorrow</p>
              <ul className="space-y-1 text-xs">
                {review.proposals.map(({ block, saidMinutes }) => (
                  <li key={block.id} className="flex justify-between gap-2">
                    <span className="truncate text-zinc-100">
                      <span className="font-mono tabular-nums text-zinc-500">
                        {formatClock(block.start)}
                      </span>{" "}
                      {block.title}
                    </span>
                    {block.end - block.start < saidMinutes ? (
                      <span className="shrink-0 text-zinc-500">
                        you said {saidMinutes}, you get{" "}
                        {block.end - block.start}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {review.proposals.length > 0 ? (
            <Button
              size="sm"
              variant="outline"
              className="w-full"
              disabled={review.applied}
              onClick={() => onSetTomorrow(review.day)}
            >
              {review.applied ? "On tomorrow's calendar" : "Set tomorrow"}
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="text-xs leading-5 text-zinc-500">
          Two minutes on how it went and what you want tomorrow. You check the
          plan before it goes on the calendar.
        </p>
      )}
    </section>
  );
}
