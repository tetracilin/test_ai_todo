import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { authApi } from "../api/auth";
import { queryKeys } from "../lib/queryKeys";

/** How long before the login session ends the warning starts. */
export const LOGIN_END_WARNING_MS = 10 * 60 * 1000;

export function shouldWarnBeforeLoginEnd(expiresAtMs: number, nowMs: number): boolean {
  return nowMs >= expiresAtMs - LOGIN_END_WARNING_MS && nowMs < expiresAtMs;
}

function formatClockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * Warns that the login session ends soon, so work can be saved first.
 *
 * Reads the end time from the shared session query (no polling). One timeout is armed for the
 * next boundary — the 10 minute mark, then the end — and the clock is re-read on visibility or
 * focus, so a computer that slept through the mark still shows the banner right away.
 */
export function SessionExpiryBanner() {
  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    retry: false,
  });
  const rawExpiresAt = session?.session.expiresAt;
  const expiresAtMs = rawExpiresAt ? rawExpiresAt.getTime() : null;
  const [tick, setTick] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<number | null>(null);

  useEffect(() => {
    if (expiresAtMs === null) return;
    const recheck = () => setTick((value) => value + 1);
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [expiresAtMs]);

  useEffect(() => {
    if (expiresAtMs === null) return;
    const current = Date.now();
    const warnAt = expiresAtMs - LOGIN_END_WARNING_MS;
    const nextBoundary = current < warnAt ? warnAt : current < expiresAtMs ? expiresAtMs : null;
    if (nextBoundary === null) return;
    const timer = window.setTimeout(() => setTick((value) => value + 1), nextBoundary - current);
    return () => window.clearTimeout(timer);
  }, [expiresAtMs, tick]);

  if (expiresAtMs === null) return null;
  const now = Date.now();
  if (!shouldWarnBeforeLoginEnd(expiresAtMs, now) || dismissedFor === expiresAtMs) return null;

  return (
    <div
      role="status"
      className="border-b border-amber-300/60 bg-amber-50 text-amber-950 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-100"
    >
      <div className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
        <p className="min-w-0">
          Your login ends at <span className="font-semibold">{formatClockTime(expiresAtMs)}</span>. Save your work now.
        </p>
        <button
          type="button"
          aria-label="Close"
          title="Close"
          className="inline-flex shrink-0 items-center rounded-md p-1 text-amber-900 transition-colors hover:bg-amber-900/10 dark:text-amber-100 dark:hover:bg-amber-100/10"
          onClick={() => setDismissedFor(expiresAtMs)}
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
