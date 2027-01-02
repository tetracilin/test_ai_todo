import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { taskEstimatesApi } from "../../api/taskEstimates";
import { queryKeys } from "../../lib/queryKeys";
import { PropertyRow } from "./primitives";

/** One man-day is 8 hours of human work. Agent run time is shown apart, never added. */
export const MINUTES_PER_MAN_DAY = 480;

export function formatManDays(minutes: number): string {
  return Number((minutes / MINUTES_PER_MAN_DAY).toFixed(2)).toString();
}

function formatHours(minutes: number): string {
  return Number((minutes / 60).toFixed(1)).toString();
}

function parseManDays(raw: string, allowZero: boolean): number | null {
  const text = raw.trim();
  const value = Number(text);
  if (text === "" || !Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) return null;
  return Math.round(value * MINUTES_PER_MAN_DAY);
}

const RANGE_FIELDS = ["low", "likely", "high"] as const;
type RangeField = (typeof RANGE_FIELDS)[number];
const EMPTY_RANGE: Record<RangeField, string> = { low: "", likely: "", high: "" };
const INVALID_RANGE_MESSAGE =
  "Enter man-days where low is not more than likely, and likely is not more than high.";

interface IssueEffortRowProps {
  companyId: string | null;
  issueId: string;
  status: string;
  /** Instance flag `enableTaskEstimates`. When false nothing renders and no request is made. */
  enabled: boolean;
}

export function IssueEffortRow({ companyId, issueId, status, enabled }: IssueEffortRowProps) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.issues.taskEstimates(issueId);
  const { data, isError, refetch } = useQuery({
    queryKey,
    queryFn: () => taskEstimatesApi.get(companyId!, issueId),
    enabled: enabled && !!companyId,
  });

  const [draftIssueId, setDraftIssueId] = useState(issueId);
  const [editing, setEditing] = useState(false);
  const [range, setRange] = useState<Record<RangeField, string>>(EMPTY_RANGE);
  const [actual, setActual] = useState("");
  const [actualDirty, setActualDirty] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (draftIssueId !== issueId) {
    setDraftIssueId(issueId);
    setEditing(false);
    setRange(EMPTY_RANGE);
    setActual("");
    setActualDirty(false);
    setWhyOpen(false);
    setError(null);
  }

  const savedActualMinutes = data?.actual?.humanMinutes ?? null;
  useEffect(() => {
    if (actualDirty) return;
    setActual(savedActualMinutes == null ? "" : formatManDays(savedActualMinutes));
  }, [savedActualMinutes, actualDirty]);

  const saveManual = useMutation({
    mutationFn: (data: { humanLowMinutes: number; humanLikelyMinutes: number; humanHighMinutes: number }) =>
      taskEstimatesApi.saveManual(companyId!, issueId, data),
    onSuccess: async () => { setError(null); setEditing(false); setRange(EMPTY_RANGE); await queryClient.invalidateQueries({ queryKey }); },
    onError: (err) => setError(err instanceof Error && err.message ? err.message : "Could not save effort."),
  });

  const saveActual = useMutation({
    mutationFn: (humanMinutes: number) => taskEstimatesApi.saveActual(companyId!, issueId, { humanMinutes }),
    onSuccess: async () => { setError(null); setActualDirty(false); await queryClient.invalidateQueries({ queryKey }); },
    onError: (err) => setError(err instanceof Error && err.message ? err.message : "Could not save actual effort."),
  });

  const generateEstimate = useMutation({
    mutationFn: () => taskEstimatesApi.generate(companyId!, issueId),
    onSuccess: async () => { setError(null); await queryClient.invalidateQueries({ queryKey }); },
    onError: (err) => setError(err instanceof Error && err.message ? err.message : "Could not estimate effort."),
  });

  if (!enabled || !companyId) return null;

  const effective = data?.effective ?? null;
  const hasRange = effective != null && effective.humanLowMinutes != null && effective.humanLikelyMinutes != null && effective.humanHighMinutes != null;
  const actualMinutes = parseManDays(actual, true);
  const newest = data?.estimates[0] ?? null;
  const failedReasons = newest?.status === "failed" ? (newest.reasons ?? []).filter((reason) => reason.trim() !== "") : [];
  const whyReasons = (effective?.reasons ?? []).filter((reason) => reason.trim() !== "").slice(0, 3);
  const rawSampleSize = effective?.inputsUsed?.sampleSize;
  const sampleSize = typeof rawSampleSize === "number" ? rawSampleSize : null;
  const canExplain = whyReasons.length > 0 || sampleSize != null;

  const handleSaveManual = () => {
    const low = parseManDays(range.low, false);
    const likely = parseManDays(range.likely, false);
    const high = parseManDays(range.high, false);
    if (low == null || likely == null || high == null || low > likely || likely > high) {
      setError(INVALID_RANGE_MESSAGE);
      return;
    }
    saveManual.mutate({ humanLowMinutes: low, humanLikelyMinutes: likely, humanHighMinutes: high });
  };

  return (
    <PropertyRow label="Effort" wrap>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {isError ? (
            <>
              <span className="text-sm text-destructive" role="alert">Could not load effort.</span>
              <Button type="button" variant="outline" size="xs" onClick={() => void refetch()}>Retry</Button>
            </>
          ) : (
            <span className="text-sm">
              {hasRange ? (
                <>
                  {formatManDays(effective.humanLowMinutes!)}–{formatManDays(effective.humanHighMinutes!)} man-days,
                  likely {formatManDays(effective.humanLikelyMinutes!)}
                  {effective.confidence ? ` · Confidence: ${effective.confidence}` : ""}
                  {" · Experimental"}
                </>
              ) : (
                "No estimate yet"
              )}
            </span>
          )}
          <Button type="button" variant="outline" size="xs"
            onClick={() => { setError(null); setEditing((value) => !value); }}>
            Set my own
          </Button>
          <Button type="button" variant="outline" size="xs" disabled={generateEstimate.isPending}
            onClick={() => { setError(null); generateEstimate.mutate(); }}>
            Estimate
          </Button>
          {canExplain ? (
            <Button type="button" variant="ghost" size="xs" aria-expanded={whyOpen}
              onClick={() => setWhyOpen((value) => !value)}>
              Why
            </Button>
          ) : null}
        </div>

        {failedReasons.length > 0 ? (
          <span className="text-xs text-destructive" role="status">{failedReasons.join(" · ")}</span>
        ) : null}

        {whyOpen && canExplain ? (
          <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            {whyReasons.map((reason, index) => <span key={`${index}-${reason}`}>{reason}</span>)}
            {sampleSize != null ? <span>Similar tasks: {sampleSize}</span> : null}
          </div>
        ) : null}

        {effective && effective.agentLowMinutes != null && effective.agentHighMinutes != null ? (
          <span className="text-xs text-muted-foreground">Agent run time: {formatHours(effective.agentLowMinutes)}–{formatHours(effective.agentHighMinutes)} h</span>
        ) : null}

        {editing ? (
          <div className="flex flex-wrap items-end gap-1.5">
            {RANGE_FIELDS.map((field) => (
              <label key={field} className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                {field[0].toUpperCase() + field.slice(1)}
                <Input aria-label={field[0].toUpperCase() + field.slice(1)} className="h-7 w-16" inputMode="decimal"
                  value={range[field]} onChange={(event) => setRange((current) => ({ ...current, [field]: event.target.value }))} />
              </label>
            ))}
            <span className="pb-1.5 text-xs text-muted-foreground">man-days</span>
            <Button type="button" size="xs" onClick={handleSaveManual} disabled={saveManual.isPending}>Save</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        ) : null}

        {status === "done" ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              Actual effort
              <Input aria-label="Actual effort" className="h-7 w-16" inputMode="decimal" placeholder="0" value={actual}
                onChange={(event) => { setActualDirty(true); setActual(event.target.value); }} />
            </label>
            <span className="text-xs text-muted-foreground">man-days</span>
            <Button type="button" size="xs" disabled={!actualDirty || actualMinutes == null || saveActual.isPending}
              onClick={() => { if (actualMinutes != null) saveActual.mutate(actualMinutes); }}>
              Save actual effort
            </Button>
          </div>
        ) : null}

        {error ? <span className="text-xs text-destructive" role="alert">{error}</span> : null}
      </div>
    </PropertyRow>
  );
}
