import { useCallback, useEffect, useRef, useState } from "react";
import { IssueStatusBadge } from "./StatusBadge";
import { cn } from "../lib/utils";

export interface AgendaItem {
  issueId: string;
  identifier: string | null;
  title: string;
  status: string;
  scheduledAt: string;
  scheduledDurationMinutes: number | null;
}

interface ScheduleAgendaGridProps {
  date: Date;
  startHour: number;
  endHour: number;
  pixelsPerHour?: number;
  items: AgendaItem[];
  selectedItemId?: string | null;
  onSelectItem: (issueId: string) => void;
  /** Click an empty slot to schedule something new at that time. */
  onSlotClick?: (at: Date) => void;
  /** A previously-unscheduled issue was dropped at this time. */
  onDropIssue?: (issueId: string, at: Date) => void;
  /** Drag an already-scheduled item to reposition it in time. */
  onRescheduleItem?: (issueId: string, at: Date) => void;
  /** Resize the bottom edge to change duration (minutes, snapped to 15). */
  onResizeItem?: (issueId: string, durationMinutes: number) => void;
}

function formatHourLabel(hour: number): string {
  if (hour === 0) return "12 AM";
  if (hour === 12) return "12 PM";
  return hour > 12 ? `${hour - 12} PM` : `${hour} AM`;
}

/** 24-hour wall clock, zero padded: `09:05`. */
function formatClockTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * The block's scheduled slot, `09:00 - 12:00`, from its start and duration.
 * The end is derived from the duration the block is drawn with, so a live
 * resize previews the new end time.
 */
export function formatSlotRange(start: Date, durationMinutes: number): string {
  const end = new Date(start.getTime() + Math.max(1, durationMinutes) * 60_000);
  return `${formatClockTime(start)} - ${formatClockTime(end)}`;
}

export function ScheduleAgendaGrid({
  date,
  startHour,
  endHour,
  pixelsPerHour = 60,
  items,
  selectedItemId,
  onSelectItem,
  onSlotClick,
  onDropIssue,
  onRescheduleItem,
  onResizeItem,
}: ScheduleAgendaGridProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const resizeState = useRef<{
    issueId: string;
    initialY: number;
    initialMinutes: number;
    latestMinutes: number;
  } | null>(null);
  const [liveResize, setLiveResize] = useState<{ issueId: string; minutes: number } | null>(null);
  const onResizeItemRef = useRef(onResizeItem);
  onResizeItemRef.current = onResizeItem;

  const hours = Array.from({ length: endHour - startHour + 1 }, (_, i) => startHour + i);
  const gridHeight = (endHour - startHour) * pixelsPerHour;

  const yToDate = useCallback(
    (offsetY: number) => {
      const minutesFromStart = Math.max(0, (offsetY / pixelsPerHour) * 60);
      const rounded = Math.round(minutesFromStart / 15) * 15;
      const result = new Date(date);
      result.setHours(startHour, 0, 0, 0);
      result.setMinutes(result.getMinutes() + rounded);
      return result;
    },
    [date, startHour, pixelsPerHour],
  );

  const handleGridClick = (e: React.MouseEvent) => {
    if (!onSlotClick) return;
    // Clicks on an agenda block select it instead of scheduling a new slot;
    // every other click inside the grid (hour lines, the empty-state hint,
    // the wrapper around a block) means "add a task at this time".
    if ((e.target as HTMLElement).closest?.("[data-agenda-item]")) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    onSlotClick(yToDate(e.clientY - rect.top));
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const at = yToDate(e.clientY - rect.top);
    const issueId = e.dataTransfer.getData("application/x-issue-id");
    if (!issueId) return;
    const isReschedule = items.some((item) => item.issueId === issueId);
    if (isReschedule) onRescheduleItem?.(issueId, at);
    else onDropIssue?.(issueId, at);
  };

  const handleResizeMove = useCallback(
    (e: MouseEvent | TouchEvent) => {
      const state = resizeState.current;
      if (!state) return;
      const clientY = "touches" in e ? e.touches[0]?.clientY ?? state.initialY : e.clientY;
      const deltaMinutes = ((clientY - state.initialY) / pixelsPerHour) * 60;
      let minutes = Math.round(state.initialMinutes + deltaMinutes);
      minutes = Math.max(15, Math.round(minutes / 15) * 15);
      state.latestMinutes = minutes;
      setLiveResize({ issueId: state.issueId, minutes });
    },
    [pixelsPerHour],
  );

  const finishResize = useCallback(() => {
    const state = resizeState.current;
    resizeState.current = null;
    window.removeEventListener("mousemove", handleResizeMove);
    window.removeEventListener("mouseup", finishResize);
    window.removeEventListener("touchmove", handleResizeMove);
    window.removeEventListener("touchend", finishResize);
    setLiveResize(null);
    if (state && state.latestMinutes !== state.initialMinutes) {
      onResizeItemRef.current?.(state.issueId, state.latestMinutes);
    }
  }, [handleResizeMove]);

  useEffect(() => finishResize, [finishResize]);

  const startResize = (e: React.MouseEvent | React.TouchEvent, item: AgendaItem) => {
    if (!onResizeItem) return;
    e.preventDefault();
    e.stopPropagation();
    const clientY = "touches" in e ? e.touches[0]?.clientY ?? 0 : e.clientY;
    const initialMinutes = item.scheduledDurationMinutes ?? 30;
    resizeState.current = {
      issueId: item.issueId,
      initialY: clientY,
      initialMinutes,
      latestMinutes: initialMinutes,
    };
    window.addEventListener("mousemove", handleResizeMove);
    window.addEventListener("mouseup", finishResize);
    window.addEventListener("touchmove", handleResizeMove, { passive: false });
    window.addEventListener("touchend", finishResize);
  };

  return (
    <div className="flex">
      <div className="w-14 shrink-0 pr-2 pt-1 text-right">
        {hours.map((hour) => (
          <div key={hour} className="text-(length:--text-micro) text-muted-foreground" style={{ height: `${pixelsPerHour}px` }}>
            {formatHourLabel(hour)}
          </div>
        ))}
      </div>
      <div
        ref={containerRef}
        className="relative flex-1 border-l border-border"
        style={{ height: `${gridHeight}px` }}
        onClick={handleGridClick}
        onDrop={handleDrop}
        onDragOver={(e) => e.preventDefault()}
      >
        {hours.map((hour, index) =>
          index > 0 ? (
            <div
              key={hour}
              className="absolute w-full border-t border-border"
              style={{ top: `${index * pixelsPerHour}px` }}
            />
          ) : null,
        )}

        {items.map((item) => {
          const itemDate = new Date(item.scheduledAt);
          const minutesFromStart = (itemDate.getHours() - startHour) * 60 + itemDate.getMinutes();
          const top = (minutesFromStart / 60) * pixelsPerHour;
          const duration =
            liveResize?.issueId === item.issueId ? liveResize.minutes : item.scheduledDurationMinutes ?? 30;
          const height = Math.max(22, (duration / 60) * pixelsPerHour - 2);
          const selected = item.issueId === selectedItemId;
          const slotRange = formatSlotRange(itemDate, duration);
          const isOngoing = item.status === "in_progress";

          return (
            <div
              key={item.issueId}
              className="absolute w-full pr-1"
              style={{ top: `${top}px`, height: `${height}px`, zIndex: selected ? 10 : 1 }}
            >
              <div
                data-testid={`agenda-item-${item.issueId}`}
                data-agenda-item={item.issueId}
                draggable={!!onRescheduleItem}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("application/x-issue-id", item.issueId);
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectItem(item.issueId);
                }}
                className={cn(
                  "group relative flex h-full w-full flex-col justify-between overflow-hidden rounded-md border p-1.5 text-left text-xs shadow-sm transition-all",
                  "bg-primary/15 border-primary/30 hover:bg-primary/20 cursor-pointer",
                  selected && "ring-2 ring-primary ring-offset-1 ring-offset-background",
                  onRescheduleItem && "cursor-grab active:cursor-grabbing",
                )}
              >
                <div className="flex min-w-0 items-start justify-between gap-1">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">{item.title}</p>
                    {item.identifier && (
                      <p className="truncate text-(length:--text-nano) text-muted-foreground">{item.identifier}</p>
                    )}
                  </div>
                  {isOngoing && (
                    <span className="shrink-0 rounded-full border border-primary/40 bg-primary/15 px-1.5 py-0.5 text-(length:--text-nano) font-medium text-foreground">
                      Ongoing
                    </span>
                  )}
                </div>
                <div className="flex items-center justify-between gap-1">
                  <IssueStatusBadge status={item.status} />
                  <span className="shrink-0 text-(length:--text-nano) text-muted-foreground" title={`Scheduled ${slotRange}`}>
                    {slotRange}
                  </span>
                </div>
                {onResizeItem && (
                  <div
                    onMouseDown={(e) => startResize(e, item)}
                    onTouchStart={(e) => startResize(e, item)}
                    style={{ touchAction: "none" }}
                    className="absolute -bottom-1.5 left-1/2 h-3 w-3 -translate-x-1/2 cursor-ns-resize rounded-full border-2 border-primary bg-background opacity-0 group-hover:opacity-100"
                    aria-label="Resize duration"
                  />
                )}
              </div>
            </div>
          );
        })}

        {items.length === 0 && (
          <div className="absolute inset-x-0 top-4 text-center text-sm text-muted-foreground">
            Nothing scheduled. Click the grid to add a time, or drag an item here.
          </div>
        )}
      </div>
    </div>
  );
}
