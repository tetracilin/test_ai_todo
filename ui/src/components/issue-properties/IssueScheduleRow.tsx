import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { IssueScheduling } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { schedulingApi } from "../../api/scheduling";
import { queryKeys } from "../../lib/queryKeys";
import { formatSlotRange } from "../ScheduleAgendaGrid";
import { toDateTimeLocalValue } from "./helpers";
import { PropertyRow } from "./primitives";

/** Duration used to draw a slot that has a start but no stored duration. */
const DEFAULT_DURATION_MINUTES = 30;
/** Duration offered when a task gets its first slot. */
const NEW_SLOT_DURATION_MINUTES = 60;

function slotDurationMinutes(scheduling: IssueScheduling | null): number {
  return Math.max(1, scheduling?.scheduledDurationMinutes ?? DEFAULT_DURATION_MINUTES);
}

export function isInsideSlot(nowMs: number, startMs: number, durationMinutes: number): boolean {
  return nowMs >= startMs && nowMs < startMs + Math.max(1, durationMinutes) * 60_000;
}

function nextWholeHour(now: Date): Date {
  const next = new Date(now);
  next.setMinutes(0, 0, 0);
  next.setHours(next.getHours() + 1);
  return next;
}

interface IssueScheduleRowProps {
  companyId: string | null;
  issueId: string;
  /** False for a person without write access: the slot shows, the controls do not. */
  canWrite: boolean;
}

export function IssueScheduleRow({ companyId, issueId, canWrite }: IssueScheduleRowProps) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.scheduling.issue(companyId ?? "none", issueId);
  const { data, isError, refetch } = useQuery({
    queryKey,
    queryFn: () => schedulingApi.getIssueScheduling(companyId!, issueId),
    enabled: !!companyId,
  });
  const scheduling = data?.scheduling ?? null;
  const startDate = scheduling?.scheduledAt ? new Date(scheduling.scheduledAt) : null;
  const validStart = startDate && !Number.isNaN(startDate.getTime()) ? startDate : null;
  const duration = slotDurationMinutes(scheduling);
  const slotEnd = validStart ? new Date(validStart.getTime() + duration * 60_000) : null;
  const slotText = validStart ? formatSlotRange(validStart, duration) : null;

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const ongoing = validStart ? isInsideSlot(nowMs, validStart.getTime(), duration) : false;

  const [editing, setEditing] = useState(false);
  const [startInput, setStartInput] = useState("");
  const [endInput, setEndInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refreshScheduleLists = async () => {
    if (!companyId) return;
    // Prefix of queryKeys.scheduling.scheduledIssues: the Schedule page lists refresh.
    await queryClient.invalidateQueries({ queryKey: ["scheduling", companyId, "scheduled-issues"] });
  };

  const save = useMutation({
    mutationFn: (payload: { scheduledAt: string; scheduledDurationMinutes: number }) =>
      schedulingApi.upsertIssueScheduling(companyId!, issueId, payload),
    onSuccess: async (response) => {
      queryClient.setQueryData(queryKey, response);
      setError(null);
      setEditing(false);
      await refreshScheduleLists();
    },
    onError: (err) => setError(err instanceof Error && err.message.trim() ? err.message : "Could not save the schedule."),
  });

  const clear = useMutation({
    mutationFn: () => schedulingApi.clearIssueScheduling(companyId!, issueId),
    onSuccess: async () => {
      queryClient.setQueryData(queryKey, { scheduling: null });
      setError(null);
      setEditing(false);
      await refreshScheduleLists();
    },
    onError: (err) => setError(err instanceof Error && err.message.trim() ? err.message : "Could not remove the schedule."),
  });

  if (!companyId) return null;

  // Save and Remove must never be in flight together: a late PUT would bring back a removed slot.
  const busy = save.isPending || clear.isPending;

  const openEditor = () => {
    setError(null);
    if (validStart && slotEnd) {
      setStartInput(toDateTimeLocalValue(validStart.toISOString()));
      setEndInput(toDateTimeLocalValue(slotEnd.toISOString()));
    } else {
      const start = nextWholeHour(new Date());
      setStartInput(toDateTimeLocalValue(start.toISOString()));
      setEndInput(toDateTimeLocalValue(new Date(start.getTime() + NEW_SLOT_DURATION_MINUTES * 60_000).toISOString()));
    }
    setEditing(true);
  };

  const handleSave = () => {
    if (busy) return;
    const start = startInput ? new Date(startInput) : null;
    const end = endInput ? new Date(endInput) : null;
    if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      setError("Choose a Start and an End time.");
      return;
    }
    const minutes = Math.round((end.getTime() - start.getTime()) / 60_000);
    if (minutes < 1) {
      setError("End must be after Start.");
      return;
    }
    if (minutes > 24 * 60) {
      setError("The slot can be at most 24 hours.");
      return;
    }
    setError(null);
    save.mutate({ scheduledAt: start.toISOString(), scheduledDurationMinutes: minutes });
  };

  return (
    <PropertyRow label="Schedule" wrap>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {isError ? (
            <>
              <span className="text-sm text-destructive" role="alert">Could not load the schedule.</span>
              <Button type="button" variant="outline" size="xs" onClick={() => void refetch()}>Retry</Button>
            </>
          ) : slotText ? (
            <>
              <span className="text-sm" data-testid="schedule-slot">{slotText}</span>
              {ongoing ? (
                <span
                  data-testid="schedule-ongoing-badge"
                  className="shrink-0 rounded-full border border-primary/40 bg-primary/15 px-1.5 py-0.5 text-(length:--text-nano) font-medium text-foreground"
                >
                  Ongoing
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-sm text-muted-foreground">No schedule</span>
          )}
          {canWrite ? (
            <Button type="button" variant="outline" size="xs" disabled={busy} onClick={openEditor}>Schedule</Button>
          ) : null}
          {canWrite && slotText ? (
            <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => { if (!busy) clear.mutate(); }}>
              Remove
            </Button>
          ) : null}
        </div>

        {canWrite && editing ? (
          <div className="flex flex-wrap items-end gap-1.5">
            <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
              Start
              <Input
                aria-label="Start"
                type="datetime-local"
                className="h-7 w-40"
                value={startInput}
                onChange={(event) => setStartInput(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
              End
              <Input
                aria-label="End"
                type="datetime-local"
                className="h-7 w-40"
                value={endInput}
                onChange={(event) => setEndInput(event.target.value)}
              />
            </label>
            <Button type="button" size="xs" disabled={busy} onClick={handleSave}>Save</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => { setEditing(false); setError(null); }}>
              Cancel
            </Button>
          </div>
        ) : null}

        {error ? <span className="text-xs text-destructive" role="alert">{error}</span> : null}
      </div>
    </PropertyRow>
  );
}
