import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_ESTIMATOR_ALLOWED_INPUTS, DEFAULT_ESTIMATOR_MINUTES_PER_MAN_DAY, ESTIMATOR_INPUT_KEYS, type EstimatorInputKey } from "@paperclipai/shared";
import { taskEstimatesApi } from "../api/taskEstimates";
import { queryKeys } from "../lib/queryKeys";
import { Field, ToggleField } from "./agent-config-primitives";
import { Button } from "@/components/ui/button";
const INPUT_LABELS: Record<EstimatorInputKey, string> = { who: "Who is assigned", experience: "Experience level", description: "Task description", clarity: "How clear the task is", pastRuns: "Past run times" };
const ESTIMATES_ONLY = "Experience level is used for estimates only, never to judge performance.";
export function CompanyEstimatorSettings({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const settingsKey = queryKeys.companies.estimatorSettings(companyId);
  const settingsQuery = useQuery({ queryKey: settingsKey, queryFn: () => taskEstimatesApi.getEstimatorSettings(companyId), retry: false });
  const experienceQuery = useQuery({ queryKey: ["companies", companyId, "estimator-experience-me"], queryFn: () => taskEstimatesApi.getMyExperience(companyId), retry: false });
  const saved = settingsQuery.data?.settings, loaded = saved?.companyId === companyId, canEdit = settingsQuery.data?.canEdit === true;
  const [enabled, setEnabled] = useState(false);
  const [hours, setHours] = useState(String(DEFAULT_ESTIMATOR_MINUTES_PER_MAN_DAY / 60));
  const [allowedInputs, setAllowedInputs] = useState<Record<EstimatorInputKey, boolean>>({ ...DEFAULT_ESTIMATOR_ALLOWED_INPUTS });
  // Only settings loaded for this company fill the draft; a company change resets it.
  useEffect(() => {
    setEnabled(saved?.enabled ?? false);
    setHours(String(Number(((saved?.minutesPerManDay ?? DEFAULT_ESTIMATOR_MINUTES_PER_MAN_DAY) / 60).toFixed(2))));
    setAllowedInputs(Object.fromEntries(ESTIMATOR_INPUT_KEYS.map((key) => [key, saved?.allowedInputs?.[key] ?? DEFAULT_ESTIMATOR_ALLOWED_INPUTS[key]])) as Record<EstimatorInputKey, boolean>);
  }, [saved, companyId]);
  const saveMutation = useMutation({
    mutationFn: (minutesPerManDay: number) => taskEstimatesApi.saveEstimatorSettings(companyId, { enabled, minutesPerManDay, allowedInputs }),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: settingsKey }); },
  });
  const hoursValue = Number(hours), hoursValid = hours.trim() !== "" && Number.isFinite(hoursValue) && hoursValue >= 1 && hoursValue <= 24;
  const experienceText = experienceQuery.isError ? "Could not load your experience level." : experienceQuery.isPending ? "Your experience level: loading..." : `Your experience level: ${experienceQuery.data?.level ?? "Not set"}`;
  return (
    <div className="max-w-2xl space-y-4" data-testid="company-settings-estimator-section">
      <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Task estimator</div>
      <p className="text-xs text-muted-foreground">{ESTIMATES_ONLY}</p>
      {settingsQuery.isError ? (
        <p className="text-xs text-destructive">Could not load estimator settings.</p>
      ) : (
        <div className="space-y-3">
          <ToggleField label="Task estimator" hint="Off by default. Estimates work only while the instance flag is also on." checked={enabled} onChange={setEnabled} disabled={saveMutation.isPending || !canEdit} toggleTestId="company-settings-estimator-enabled-toggle" />
          <Field label="Hours of a man-day" hint="Human work only. Agent run time is shown beside it, never added.">
            <div className="flex items-center gap-2">
              <input type="number" min={1} max={24} step={0.5} value={hours} disabled={!canEdit} onChange={(e) => setHours(e.target.value)} className="w-28 rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none" />
              <span className="text-xs text-muted-foreground">hours</span>
            </div>
            {!hoursValid && <span className="text-xs text-destructive">Enter hours from 1 to 24.</span>}
          </Field>
          <div className="space-y-1.5">
            <div className="text-xs text-muted-foreground">Information the estimator may use</div>
            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
              {ESTIMATOR_INPUT_KEYS.map((key) => (
                <label key={key} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <input type="checkbox" className="h-4 w-4" checked={allowedInputs[key]} disabled={!canEdit} onChange={(e) => setAllowedInputs((current) => ({ ...current, [key]: e.target.checked }))} />
                  {INPUT_LABELS[key]}
                </label>
              ))}
            </div>
          </div>
          <div className="text-xs text-muted-foreground">{experienceText}{!canEdit && " Only company admins can change these settings."}</div>
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => saveMutation.mutate(Math.round(hoursValue * 60))} disabled={saveMutation.isPending || !hoursValid || !loaded || !canEdit}>{saveMutation.isPending ? "Saving..." : "Save estimator settings"}</Button>
            {saveMutation.isError && <span className="text-xs text-destructive">{saveMutation.error instanceof Error ? saveMutation.error.message : "Failed to save estimator settings"}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
