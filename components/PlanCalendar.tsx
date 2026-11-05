"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { formatClock, layoutLanes, PLAN_DAY_END, PLAN_DAY_START, type PlanBlock } from "@/lib/plan";
import { cn } from "@/lib/utils";

const PIXELS_PER_MINUTE = 0.62;
const DAY_SPAN = PLAN_DAY_END - PLAN_DAY_START;
const DRAG_THRESHOLD_PX = 3;
/** On touch, a press this long picks a block up. Anything quicker is a scroll or a tap. */
const TOUCH_HOLD_MS = 350;
const TOUCH_SCROLL_SLOP_PX = 8;
/** Below this there's no room beside a block, so its editor opens underneath. */
const NARROW_SCREEN_PX = 640;
const SHORT_BLOCK_MINUTES = 50;
/** Below this a block is too thin for a line of text; its tooltip still names it. */
const NO_TEXT_BLOCK_MINUTES = 20;
const MIN_BLOCK_HEIGHT_PX = 4;
const HOURS = Array.from({ length: DAY_SPAN / 60 - 1 }, (_, index) => PLAN_DAY_START / 60 + index + 1);

/** A block the owner can see but not touch: a logged sitting, or a locked plan. */
export type StaticBlock = { id: string; start: number; end: number; title: string; kind: PlanBlock["kind"] | "logged"; detail?: string };

export type CalendarColumn = {
  /** Becomes the `day` of blocks dropped here. Columns sharing a day can't exchange blocks. */
  day: string;
  key: string;
  head: ReactNode;
  /** Locked columns take no drags and no new blocks. */
  locked: boolean;
  blocks: PlanBlock[];
  staticBlocks?: StaticBlock[];
  /** Draws the current-time line. */
  nowMinute?: number | null;
};

type Interaction = {
  type: "move" | "resize" | "create";
  block: PlanBlock;
  sourceKey: string;
  grabOffset: number;
  anchor: number;
  startX: number;
  startY: number;
  moved: boolean;
};

/**
 * The drag calendar behind both plan views. Holds only the gesture in progress;
 * the blocks belong to the caller, and nothing changes until a gesture ends.
 *
 * Gestures: drag a block to move it (across columns too), pull its bottom edge
 * to resize, drag empty space to create, click to edit. `onCommit` fires with
 * the finished block on drop and when the editor closes with a real change. `onDelete` fires from the
 * editor. A created block with no title by the time its editor closes is
 * discarded without calling anything. `snap` is the drag grid, in minutes.
 *
 * On touch the calendar must not trap scrolling, so a gesture is only a drag
 * after a press and hold; a tap on a block edits it, and a swipe scrolls the page.
 * `newBlockId` supplies ids, so callers own how they're made.
 */
export function PlanCalendar({ columns, snap, onCommit, onDelete, newBlockId, kindsEditable, timersApply }: {
  columns: CalendarColumn[];
  snap: number;
  onCommit: (block: PlanBlock, sourceKey: string) => void;
  onDelete: (block: PlanBlock, sourceKey: string) => void;
  newBlockId: () => string;
  /** Offered in the editor; a block already holding another kind keeps it as an option. */
  kindsEditable: PlanBlock["kind"][];
  /** Whether these blocks run timers at all. What already happened doesn't. */
  timersApply: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const interaction = useRef<Interaction | null>(null);
  const touchHold = useRef<{ pending: Interaction; timer: ReturnType<typeof setTimeout> } | null>(null);
  /**
   * A tap opens the editor on its click, not its pointerup. Touch browsers send a
   * mousedown between the two, which moves focus to the block and would dismiss an
   * editor opened any earlier.
   */
  const tappedBlockId = useRef<string | null>(null);
  const [draft, setDraft] = useState<{ block: PlanBlock; columnKey: string; sourceKey: string } | null>(null);
  const [editor, setEditor] = useState<{ block: PlanBlock; original: PlanBlock; isNew: boolean; sourceKey: string; rect: DOMRect } | null>(null);

  const firstNowColumn = columns.findIndex((column) => column.nowMinute != null);
  useEffect(() => {
    // On a narrow screen the week opens on today, not on Monday.
    const element = root.current?.querySelector<HTMLElement>(`[data-plan-col="${columns[firstNowColumn]?.key}"]`);
    if (root.current && element) root.current.scrollLeft = element.offsetLeft - 44;
    // Only on arrival: scrolling on every render would fight the owner's own scrolling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const snapped = (minute: number) => Math.round(minute / snap) * snap;
  const clampRange = (minute: number) => Math.min(PLAN_DAY_END, Math.max(PLAN_DAY_START, minute));
  const columnAt = (x: number) => {
    for (const element of root.current?.querySelectorAll<HTMLElement>("[data-plan-col]") ?? []) {
      const rect = element.getBoundingClientRect();
      if (x >= rect.left && x < rect.right) return { element, key: element.dataset.planCol as string };
    }
    return null;
  };
  const columnElement = (key: string) => root.current?.querySelector<HTMLElement>(`[data-plan-col="${key}"]`) ?? null;
  const minuteAt = (y: number, element: HTMLElement) => (y - element.getBoundingClientRect().top) / PIXELS_PER_MINUTE + PLAN_DAY_START;

  useEffect(() => {
    function onMove(event: PointerEvent) {
      const held = touchHold.current;
      if (held && Math.hypot(event.clientX - held.pending.startX, event.clientY - held.pending.startY) > TOUCH_SCROLL_SLOP_PX) {
        clearTimeout(held.timer);
        touchHold.current = null;
      }
      const active = interaction.current;
      if (!active) return;
      if (!active.moved && Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < DRAG_THRESHOLD_PX) return;
      active.moved = true;
      const { block } = active;
      if (active.type === "create") {
        const element = columnElement(active.sourceKey);
        if (!element) return;
        const minute = clampRange(snapped(minuteAt(event.clientY, element)));
        const next = minute >= active.anchor
          ? { ...block, start: active.anchor, end: Math.max(minute, active.anchor + snap) }
          : { ...block, start: minute, end: active.anchor };
        active.block = next;
        setDraft({ block: next, columnKey: active.sourceKey, sourceKey: active.sourceKey });
      } else if (active.type === "resize") {
        const element = columnElement(active.sourceKey);
        if (!element) return;
        const end = Math.max(block.start + snap, clampRange(snapped(minuteAt(event.clientY, element))));
        active.block = { ...block, end };
        setDraft({ block: active.block, columnKey: active.sourceKey, sourceKey: active.sourceKey });
      } else {
        const hovered = columnAt(event.clientX);
        const usable = hovered && !columns.find((column) => column.key === hovered.key)?.locked ? hovered : null;
        const targetKey = usable?.key ?? draftColumn(active);
        const element = columnElement(targetKey);
        if (!element) return;
        const length = block.end - block.start;
        const start = Math.min(PLAN_DAY_END - length, Math.max(PLAN_DAY_START, snapped(minuteAt(event.clientY, element) - active.grabOffset)));
        const day = columns.find((column) => column.key === targetKey)?.day ?? block.day;
        active.block = { ...block, day, start, end: start + length };
        setDraft({ block: active.block, columnKey: targetKey, sourceKey: active.sourceKey });
      }
    }
    function draftColumn(active: Interaction) {
      return columns.find((column) => column.day === active.block.day && !column.locked)?.key ?? active.sourceKey;
    }
    function onCancel() {
      if (touchHold.current) clearTimeout(touchHold.current.timer);
      touchHold.current = null;
      interaction.current = null;
      setDraft(null);
    }
    function onUp() {
      const held = touchHold.current;
      if (held) {
        // Released before the hold: a tap. Tapping a block edits it; tapping empty space does nothing.
        clearTimeout(held.timer);
        touchHold.current = null;
        tappedBlockId.current = held.pending.type === "move" ? held.pending.block.id : null;
        return;
      }
      const active = interaction.current;
      if (!active) return;
      interaction.current = null;
      if (active.type === "create" || !active.moved) {
        const element = root.current?.querySelector(`[data-block-id="${active.block.id}"]`);
        setEditor({
          block: active.block,
          original: active.block,
          isNew: active.type === "create",
          sourceKey: active.sourceKey,
          rect: element?.getBoundingClientRect() ?? new DOMRect(active.startX, active.startY, 0, 0),
        });
        setDraft(null);
        return;
      }
      onCommit(active.block, active.sourceKey);
      setDraft(null);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  });

  useEffect(() => {
    // Must be registered before the touch starts and be non-passive, or the browser
    // scrolls under a held block. Does nothing unless a drag is actually under way.
    const holdScroll = (event: TouchEvent) => {
      if (interaction.current) event.preventDefault();
    };
    document.addEventListener("touchmove", holdScroll, { passive: false });
    return () => document.removeEventListener("touchmove", holdScroll);
  }, []);

  /** Starts a gesture now with a mouse or pen; with a finger, only once the hold completes. */
  function begin(event: React.PointerEvent, gesture: Interaction, onStart?: () => void) {
    if (event.pointerType !== "touch") {
      interaction.current = gesture;
      onStart?.();
      return;
    }
    tappedBlockId.current = null;
    const timer = setTimeout(() => {
      touchHold.current = null;
      interaction.current = gesture;
      onStart?.();
    }, TOUCH_HOLD_MS);
    touchHold.current = { pending: gesture, timer };
  }

  function beginOnBlock(event: React.PointerEvent, block: PlanBlock, sourceKey: string, resize: boolean) {
    if (event.button !== 0) return;
    event.stopPropagation();
    const element = columnElement(sourceKey);
    if (!element) return;
    begin(event, {
      type: resize ? "resize" : "move",
      block,
      sourceKey,
      grabOffset: minuteAt(event.clientY, element) - block.start,
      anchor: block.start,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    });
  }

  function beginCreate(event: React.PointerEvent, column: CalendarColumn) {
    if (event.button !== 0 || column.locked) return;
    const element = columnElement(column.key);
    if (!element) return;
    const start = Math.min(PLAN_DAY_END - snap, clampRange(Math.floor(minuteAt(event.clientY, element) / snap) * snap));
    const block: PlanBlock = { id: newBlockId(), day: column.day, start, end: Math.min(PLAN_DAY_END, start + 60), title: "", kind: "work", timer: true };
    begin(
      event,
      { type: "create", block, sourceKey: column.key, grabOffset: 0, anchor: start, startX: event.clientX, startY: event.clientY, moved: false },
      () => setDraft({ block, columnKey: column.key, sourceKey: column.key }),
    );
  }

  function closeEditor(deleted = false) {
    if (!editor) return;
    const { block, isNew, sourceKey } = editor;
    setEditor(null);
    setDraft(null);
    if (deleted) {
      if (!isNew) onDelete(block, sourceKey);
      return;
    }
    if (isNew && !block.title.trim()) return;
    const saved = { ...block, title: block.title.trim() };
    if (!isNew && JSON.stringify(saved) === JSON.stringify(editor.original)) return;
    onCommit(saved, sourceKey);
  }

  const editing = editor?.block;
  const patchEditor = (patch: Partial<PlanBlock>) => setEditor((current) => (current ? { ...current, block: { ...current.block, ...patch } } : current));
  const kinds = editing && !kindsEditable.includes(editing.kind) ? [...kindsEditable, editing.kind] : kindsEditable;

  return (
    <div
      ref={root}
      className="select-none overflow-x-auto overflow-y-hidden rounded-2xl border border-white/[0.08] bg-white/[0.015]"
    >
      <div className="grid min-w-max" style={{ gridTemplateColumns: `44px repeat(${columns.length}, minmax(112px, 1fr))` }}>
        <div className="border-b border-white/[0.08]" />
        {columns.map((column) => (
          <div key={column.key} className="min-h-14 border-b border-l border-white/[0.08] px-2 py-2 text-xs">
            {column.head}
          </div>
        ))}
        <div className="relative" style={{ height: DAY_SPAN * PIXELS_PER_MINUTE }}>
          {HOURS.map((hour) => (
            <span
              key={hour}
              className="absolute right-1.5 -translate-y-1/2 font-mono text-[10px] text-zinc-600"
              style={{ top: (hour * 60 - PLAN_DAY_START) * PIXELS_PER_MINUTE }}
            >
              {hour}:00
            </span>
          ))}
        </div>
        {columns.map((column) => {
          const drafted = draft && draft.columnKey === column.key ? draft.block : null;
          const moving = draft?.block.id;
          const live = [...column.blocks.filter((block) => block.id !== moving && block.id !== editing?.id), ...(drafted ? [drafted] : []), ...(editing && editor?.sourceKey === column.key ? [editing] : [])];
          const statics = column.staticBlocks ?? [];
          const lanes = layoutLanes([...live, ...statics]);
          return (
            <div
              key={column.key}
              data-plan-col={column.key}
              onPointerDown={(event) => beginCreate(event, column)}
              className={cn("relative border-l border-white/[0.08]", column.locked ? "cursor-default bg-white/[0.012]" : "cursor-crosshair")}
              style={{
                height: DAY_SPAN * PIXELS_PER_MINUTE,
                touchAction: "pan-x pan-y",
                WebkitTouchCallout: "none",
                backgroundImage: `repeating-linear-gradient(to bottom, rgba(255,255,255,.055) 0 1px, transparent 1px ${60 * PIXELS_PER_MINUTE}px)`,
              }}
            >
              {statics.map((block) => (
                <BlockFace key={block.id} id={block.id} start={block.start} end={block.end} title={block.title} kind={block.kind} detail={block.detail} place={lanes.get(block.id)} />
              ))}
              {live.map((block) => (
                <BlockFace
                  key={block.id}
                  id={block.id}
                  start={block.start}
                  end={block.end}
                  title={block.title || "New block"}
                  kind={block.kind}
                  detail={timersApply && block.kind === "work" && !block.timer ? "no timer" : undefined}
                  place={lanes.get(block.id)}
                  selected={editing?.id === block.id}
                  editable={!column.locked}
                  onBodyDown={(event) => beginOnBlock(event, block, column.key, false)}
                  onHandleDown={(event) => beginOnBlock(event, block, column.key, true)}
                  onOpen={(rect) => setEditor({ block, original: block, isNew: false, sourceKey: column.key, rect })}
                  onTapped={(rect) => {
                    if (tappedBlockId.current !== block.id) return;
                    tappedBlockId.current = null;
                    setEditor({ block, original: block, isNew: false, sourceKey: column.key, rect });
                  }}
                />
              ))}
              {column.nowMinute != null && column.nowMinute >= PLAN_DAY_START && column.nowMinute <= PLAN_DAY_END ? (
                <div className="pointer-events-none absolute inset-x-0 z-10 h-px bg-rose-400" style={{ top: (column.nowMinute - PLAN_DAY_START) * PIXELS_PER_MINUTE }}>
                  <span className="absolute -left-1 -top-1 size-2 rounded-full bg-rose-400" />
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <Popover open={Boolean(editor)} onOpenChange={(open) => { if (!open) closeEditor(); }}>
        {editor ? (
          <PopoverAnchor
            className="pointer-events-none fixed"
            style={{ left: editor.rect.left, top: editor.rect.top, width: editor.rect.width, height: editor.rect.height }}
          />
        ) : null}
        <PopoverContent side={typeof window !== "undefined" && window.innerWidth < NARROW_SCREEN_PX ? "bottom" : "right"} align="start" sideOffset={8} collisionPadding={8} className="w-64 space-y-3 border-white/[0.12] bg-zinc-900 p-3">
          {editing ? (
            <>
              <Input
                autoFocus
                aria-label="Block title"
                placeholder="What are you doing?"
                maxLength={120}
                value={editing.title}
                onChange={(event) => patchEditor({ title: event.target.value })}
                onKeyDown={(event) => { if (event.key === "Enter") closeEditor(); }}
                className="border-white/[0.12] bg-black/30"
              />
              <p className="font-mono text-xs tabular-nums text-zinc-400">{formatClock(editing.start)} to {formatClock(editing.end)}</p>
              <Choice
                label="Type"
                options={kinds.map((kind) => ({ value: kind, label: kind === "work" ? "Work" : kind === "away" ? "Time away" : "Drift" }))}
                value={editing.kind}
                onChange={(kind) => patchEditor({ kind })}
              />
              {editing.kind === "work" && timersApply ? (
                <Choice
                  label="Timer"
                  options={[{ value: "deadline" as const, label: "Deadline" }, { value: "open" as const, label: "No timer" }]}
                  value={editing.timer ? "deadline" : "open"}
                  onChange={(value) => patchEditor({ timer: value === "deadline" })}
                />
              ) : null}
              <div className="flex gap-2">
                <Button variant="outline" size="sm" className="flex-1" onClick={() => closeEditor(true)}>Delete</Button>
                <Button size="sm" className="flex-1" onClick={() => closeEditor()}>Done</Button>
              </div>
            </>
          ) : null}
        </PopoverContent>
      </Popover>
    </div>
  );
}

function Choice<Value extends string>({ label, options, value, onChange }: {
  label: string;
  options: { value: Value; label: string }[];
  value: Value;
  onChange: (value: Value) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex rounded-lg border border-white/[0.1] p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={cn(
            "min-h-7 flex-1 rounded-md px-2 text-xs transition-colors",
            option.value === value ? "bg-white text-black" : "text-zinc-400 hover:text-zinc-100",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

const KIND_STYLE: Record<StaticBlock["kind"], string> = {
  work: "border-l-teal-400 bg-teal-900/70 text-teal-50",
  away: "border-l-zinc-500 bg-zinc-800/90 text-zinc-200",
  drift: "border-l-rose-400 bg-rose-950/80 text-rose-100",
  logged: "border-l-zinc-600 bg-white/[0.06] text-zinc-400",
};

function BlockFace({ id, start, end, title, kind, detail, place, selected, editable, onBodyDown, onHandleDown, onOpen, onTapped }: {
  id: string;
  start: number;
  end: number;
  title: string;
  kind: StaticBlock["kind"];
  detail?: string;
  place?: { lane: number; lanes: number };
  selected?: boolean;
  editable?: boolean;
  onBodyDown?: (event: React.PointerEvent) => void;
  onHandleDown?: (event: React.PointerEvent) => void;
  onOpen?: (rect: DOMRect) => void;
  onTapped?: (rect: DOMRect) => void;
}) {
  const width = 100 / (place?.lanes ?? 1);
  const short = end - start < SHORT_BLOCK_MINUTES;
  const textless = end - start < NO_TEXT_BLOCK_MINUTES;
  return (
    <div
      data-block-id={id}
      role={editable ? "button" : undefined}
      tabIndex={editable ? 0 : undefined}
      aria-label={`${title}, ${formatClock(start)} to ${formatClock(end)}`}
      onPointerDown={editable ? onBodyDown : undefined}
      onClick={(event) => onTapped?.(event.currentTarget.getBoundingClientRect())}
      onKeyDown={(event) => {
        if (editable && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onOpen?.(event.currentTarget.getBoundingClientRect());
        }
      }}
      title={`${title}, ${formatClock(start)} to ${formatClock(end)}`}
      className={cn(
        "absolute overflow-hidden rounded-md border-l-[3px] px-1.5 py-0.5 text-xs leading-tight outline-none focus-visible:ring-2 focus-visible:ring-white/60",
        KIND_STYLE[kind],
        editable ? "cursor-grab active:cursor-grabbing" : "cursor-default",
        selected && "ring-2 ring-white/70",
      )}
      style={{
        top: (start - PLAN_DAY_START) * PIXELS_PER_MINUTE,
        height: Math.max((end - start) * PIXELS_PER_MINUTE - 2, MIN_BLOCK_HEIGHT_PX),
        left: `calc(${(place?.lane ?? 0) * width}% + 1px)`,
        width: `calc(${width}% - 3px)`,
      }}
    >
      {textless ? null : <span className="block truncate">{title}</span>}
      {short ? null : (
        <small className="block truncate font-mono text-[10px] tabular-nums opacity-70">
          {formatClock(start)}{detail ? ` · ${detail}` : ""}
        </small>
      )}
      {editable ? (
        <div aria-hidden onPointerDown={onHandleDown} className="absolute inset-x-0 bottom-0 h-1.5 cursor-ns-resize [@media(pointer:coarse)]:h-4" />
      ) : null}
    </div>
  );
}
