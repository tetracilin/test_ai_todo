import { useMemo } from "react";
import { CircleAlert } from "lucide-react";
import type { TranscriptEntry } from "../../adapters";
import { findRepeatedToolFailures } from "../../lib/repeated-tool-failures";

/**
 * Warns the operator when one tool call keeps failing with the same input.
 * Shows only the tool name and the count — never the input or the error text.
 */
export function RepeatedToolFailureWarning({ entries, adapterType }: { entries: readonly TranscriptEntry[]; adapterType?: string }) {
  const failures = useMemo(() => findRepeatedToolFailures(entries, { adapterType }), [entries, adapterType]);
  if (failures.length === 0) return null;

  return (
    <div
      role="alert"
      className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-700 dark:text-amber-300"
    >
      <div className="flex items-start gap-2">
        <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <div className="min-w-0 flex-1 space-y-0.5">
          {failures.map((failure, index) => (
            <p key={`${failure.name}-${index}`} className="text-(length:--text-micro)">
              <span className="font-semibold">{failure.name}</span> failed{" "}
              <span className="font-semibold tabular-nums">{failure.count}</span> times with the
              same input. The agent may be stuck repeating one tool call.
            </p>
          ))}
        </div>
      </div>
    </div>
  );
}
