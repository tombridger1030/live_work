"use client";

import { Plus } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  formatClock, MAX_DAY_NOTE_LENGTH, NOTE_TAGS,
  type DayNote, type NoteDraft, type NoteTag, type PlanBlock, type PlanChange,
} from "@/lib/plan";
import { cn } from "@/lib/utils";

const DEFAULT_SPAN_MINUTES = 30;
const TAG_LABELS: Record<NoteTag, string> = { work: "Work", research: "Research", paper: "Paper", phone: "Phone", break: "Break", drift: "Drift" };

const fieldClass = "rounded-md border border-white/[0.1] bg-black/20 px-2 py-1 text-sm text-zinc-100 outline-none focus-visible:border-white/25 focus-visible:ring-[3px] focus-visible:ring-white/10";

/** "HH:MM" for a time input. The end of the day shows as 00:00 and reads back as 24:00. */
function timeValue(minutes: number): string {
  const wrapped = minutes % (24 * 60);
  return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
}

function parseTime(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

type Form = { id: string; isNew: boolean; start: string; end: string; text: string; tag: NoteTag | null; blockId: string };

/**
 * A new note's span: from where the last note ended (or half an hour back) to now.
 * On an earlier day, the half hour after the last note.
 */
function newForm(notes: readonly DayNote[], nowMinute: number | null): Form {
  const lastEnd = notes.reduce<number | null>((latest, note) => (latest === null || note.endMinute > latest ? note.endMinute : latest), null);
  let start: number;
  let end: number;
  if (nowMinute === null) {
    start = Math.min(lastEnd ?? 9 * 60, 24 * 60 - DEFAULT_SPAN_MINUTES);
    end = start + DEFAULT_SPAN_MINUTES;
  } else {
    end = Math.max(1, nowMinute);
    start = lastEnd !== null && lastEnd < end ? lastEnd : Math.max(0, end - DEFAULT_SPAN_MINUTES);
  }
  return { id: crypto.randomUUID(), isNew: true, start: timeValue(start), end: timeValue(end), text: "", tag: null, blockId: "" };
}

function editForm(note: DayNote): Form {
  return { id: note.id, isNew: false, start: timeValue(note.startMinute), end: timeValue(note.endMinute), text: note.text, tag: note.tag ?? null, blockId: note.blockId ?? "" };
}

/**
 * The notes written during `day`, from the menu bar or here: each one's span, tag,
 * linked block and words, to add, correct or delete. Shown above the brain dump
 * so the evening starts from what was already said. `nowMinute` is null once the
 * whole day has passed.
 */
export function DayNotes({ day, nowMinute, notes, blocks, onChange }: {
  day: string;
  nowMinute: number | null;
  notes: readonly DayNote[];
  blocks: readonly PlanBlock[];
  onChange: (change: PlanChange) => void;
}) {
  const [form, setForm] = useState<Form | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const titles = new Map(blocks.map((block) => [block.id, block.title || "Untitled block"]));

  function open(next: Form) {
    setProblem(null);
    setForm(next);
  }

  function save() {
    if (!form) return;
    const start = parseTime(form.start);
    const parsedEnd = parseTime(form.end);
    const end = parsedEnd === 0 ? 24 * 60 : parsedEnd;
    const text = form.text.trim();
    if (start === null || end === null) return setProblem("Give it a start and an end.");
    if (end <= start) return setProblem("The end has to be after the start.");
    if (nowMinute !== null && end > nowMinute) return setProblem("That hasn't happened yet.");
    if (!text && !form.tag) return setProblem("Write a few words or pick a tag.");
    const note: NoteDraft = {
      id: form.id, day, startMinute: start, endMinute: end, text,
      ...(form.tag ? { tag: form.tag } : {}),
      ...(form.blockId ? { blockId: form.blockId } : {}),
    };
    onChange({ op: form.isNew ? "addNote" : "editNote", note });
    setForm(null);
  }

  const editor = form ? (
    <form
      className="space-y-2 rounded-xl border border-white/[0.1] bg-black/20 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") setForm(null);
      }}
    >
      <div className="flex items-center gap-2 text-xs text-zinc-500">
        <input aria-label="Note start" type="time" required value={form.start} onChange={(event) => setForm({ ...form, start: event.target.value })} className={cn(fieldClass, "min-w-0 flex-1 px-1.5 text-xs tabular-nums")} />
        to
        <input aria-label="Note end" type="time" required value={form.end} onChange={(event) => setForm({ ...form, end: event.target.value })} className={cn(fieldClass, "min-w-0 flex-1 px-1.5 text-xs tabular-nums")} />
      </div>
      <div role="group" aria-label="Tag" className="flex flex-wrap gap-1">
        {NOTE_TAGS.map((tag) => (
          <button
            key={tag}
            type="button"
            aria-pressed={form.tag === tag}
            onClick={() => setForm({ ...form, tag: form.tag === tag ? null : tag })}
            className={cn(
              "min-h-7 rounded-md border px-2 text-xs transition-colors",
              form.tag === tag ? "border-transparent bg-white text-black" : "border-white/[0.1] text-zinc-400 hover:text-zinc-100",
            )}
          >
            {TAG_LABELS[tag]}
          </button>
        ))}
      </div>
      <textarea
        autoFocus
        aria-label="Note"
        rows={3}
        maxLength={MAX_DAY_NOTE_LENGTH}
        value={form.text}
        placeholder="What happened, and why."
        onChange={(event) => setForm({ ...form, text: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save();
          }
        }}
        className={cn(fieldClass, "w-full resize-y px-3 py-2 leading-6 placeholder:text-zinc-600")}
      />
      {blocks.length > 0 ? (
        <select aria-label="Block" value={form.blockId} onChange={(event) => setForm({ ...form, blockId: event.target.value })} className={cn(fieldClass, "w-full text-xs")}>
          <option value="">No block</option>
          {blocks.map((block) => (
            <option key={block.id} value={block.id}>{formatClock(block.start)} {block.title || "Untitled block"}</option>
          ))}
        </select>
      ) : null}
      {problem ? <p role="alert" className="text-xs text-rose-300">{problem}</p> : null}
      <div className="flex gap-2">
        {form.isNew ? null : (
          <Button type="button" variant="outline" size="sm" className="flex-1" onClick={() => {
            onChange({ op: "deleteNote", id: form.id });
            setForm(null);
          }}>Delete</Button>
        )}
        <Button type="button" variant="ghost" size="sm" className="flex-1 text-zinc-400" onClick={() => setForm(null)}>Cancel</Button>
        <Button type="submit" size="sm" className="flex-1">Save</Button>
      </div>
    </form>
  ) : null;

  return (
    <section aria-label="Notes" className="space-y-2 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-zinc-500">Notes</p>
        {form?.isNew ? null : (
          <Button size="sm" variant="ghost" className="h-7 text-zinc-400" onClick={() => open(newForm(notes, nowMinute))}>
            <Plus className="size-3.5" aria-hidden /> Add note
          </Button>
        )}
      </div>
      {form?.isNew ? editor : null}
      {notes.length === 0 && !form ? (
        <p className="text-xs leading-5 text-zinc-500">Notes from the menu bar (⌥⌘N) land here, so the evening starts from what you already said.</p>
      ) : null}
      <ul className="space-y-1">
        {notes.map((note) => (
          <li key={note.id}>
            {form && !form.isNew && form.id === note.id ? editor : (
              <button type="button" onClick={() => open(editForm(note))} className="w-full rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-white/[0.05]">
                <span className="flex items-baseline gap-2 text-xs">
                  <span className="font-mono tabular-nums text-zinc-400">{formatClock(note.startMinute)}–{formatClock(note.endMinute)}</span>
                  {note.tag ? <span className={note.tag === "drift" ? "text-rose-300" : "text-teal-300"}>{TAG_LABELS[note.tag]}</span> : null}
                  {note.blockId && titles.has(note.blockId) ? <span className="min-w-0 truncate text-zinc-500">{titles.get(note.blockId)}</span> : null}
                </span>
                {note.text ? <span className="mt-0.5 block whitespace-pre-wrap break-words text-zinc-100">{note.text}</span> : null}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
