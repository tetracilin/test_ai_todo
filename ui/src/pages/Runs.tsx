import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { HEARTBEAT_RUN_STATUSES, type HeartbeatRun } from "@paperclipai/shared";
import { ListVideo } from "lucide-react";
import { Link, useSearchParams } from "@/lib/router";
import { Skeleton } from "@/components/ui/skeleton";
import { agentsApi } from "../api/agents";
import { heartbeatsApi } from "../api/heartbeats";
import { issuesApi } from "../api/issues";
import { EmptyState } from "../components/EmptyState";
import { StatusBadge } from "../components/StatusBadge";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { formatDateTime, formatDurationMs, formatTokens, runMetrics } from "../lib/utils";

const RUNS_PAGE_LIMIT = 100;
const ERROR_RUN_STATUSES = ["failed", "timed_out"] as const;
const SELECT_CLASS = "rounded-md border border-border bg-background px-2 py-1 text-xs";
const DATE_INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Keeps a YYYY-MM-DD date field value, or "" when it is not a real calendar day. */
function readDateInput(value: string | null): string {
  const raw = (value ?? "").trim();
  const match = DATE_INPUT_PATTERN.exec(raw);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const probe = new Date(year, month, day);
  return probe.getFullYear() === year && probe.getMonth() === month && probe.getDate() === day ? raw : "";
}

/** ISO time for the start/end of a YYYY-MM-DD day in the viewer's own time zone. */
function localDayBoundaryIso(value: string, boundary: "start" | "end"): string | undefined {
  if (!value) return undefined;
  const [year, month, day] = value.split("-").map(Number);
  const date = boundary === "start"
    ? new Date(year, month - 1, day, 0, 0, 0, 0)
    : new Date(year, month - 1, day, 23, 59, 59, 999);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

const RUN_SORT_KEYS = ["started", "cost", "duration"] as const;
type RunSortKey = (typeof RUN_SORT_KEYS)[number];

function runDurationMs(run: HeartbeatRun): number | null {
  if (!run.startedAt || !run.finishedAt) return null;
  const ms = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** Runs with no value for the sort key go last in both directions. */
export function sortRuns(runs: HeartbeatRun[], key: RunSortKey, direction: "asc" | "desc"): HeartbeatRun[] {
  const sign = direction === "asc" ? 1 : -1;
  const valueOf = (run: HeartbeatRun): number | null => {
    if (key === "cost") { const metrics = runMetrics(run); return metrics.costReported ? metrics.cost : null; }
    if (key === "duration") return runDurationMs(run);
    const time = run.startedAt ? new Date(run.startedAt).getTime() : NaN;
    return Number.isFinite(time) ? time : null;
  };
  return runs
    .map((run, index) => ({ run, index, value: valueOf(run) }))
    .sort((a, b) => {
      if (a.value === null && b.value === null) return a.index - b.index;
      if (a.value === null) return 1;
      if (b.value === null) return -1;
      return (a.value - b.value) * sign || a.index - b.index;
    })
    .map((entry) => entry.run);
}

function readRunIssueId(run: HeartbeatRun): string | null {
  const value = run.contextSnapshot?.issueId ?? run.contextSnapshot?.taskId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function formatRunDuration(run: HeartbeatRun): string | null {
  if (!run.startedAt || !run.finishedAt) return null;
  const ms = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
  return Number.isFinite(ms) && ms >= 0 ? formatDurationMs(ms) : null;
}

function RunRow({ run, agentName, issueLabel }: { run: HeartbeatRun; agentName: string; issueLabel: string | null }) {
  const metrics = runMetrics(run);
  return (
    <li className="border-b border-border last:border-b-0">
      <Link to={`/agents/${run.agentId}/runs/${run.id}`}
        className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 text-xs no-underline text-inherit transition-colors hover:bg-accent/20">
        <span className="min-w-32 truncate font-medium">{agentName}</span>
        <StatusBadge status={run.status} />
        <span className="text-muted-foreground tabular-nums">{run.startedAt ? formatDateTime(run.startedAt) : "-"}</span>
        <span className="tabular-nums">{formatRunDuration(run) ?? "-"}</span>
        <span className="tabular-nums">{metrics.tokensReported ? formatTokens(metrics.totalTokens) : "-"}</span>
        <span className="tabular-nums">{metrics.costReported ? `$${metrics.cost.toFixed(4)}` : "-"}</span>
        <span className="ml-auto truncate text-muted-foreground">{issueLabel ?? "-"}</span>
      </Link>
    </li>
  );
}

export function Runs() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => setBreadcrumbs([{ label: "Runs" }]), [setBreadcrumbs]);

  const agentId = searchParams.get("agentId") ?? "";
  const issueId = searchParams.get("issueId") ?? "";
  const fromDate = readDateInput(searchParams.get("from"));
  const toDate = readDateInput(searchParams.get("to"));
  const fromIso = localDayBoundaryIso(fromDate, "start");
  const toIso = localDayBoundaryIso(toDate, "end");
  const dateRangeInvalid = Boolean(fromDate && toDate && toDate < fromDate);
  const rawStatus = searchParams.get("status") ?? "";
  const status = (HEARTBEAT_RUN_STATUSES as readonly string[]).includes(rawStatus) ? rawStatus : "";
  const adapterType = searchParams.get("adapterType") ?? "";
  const model = searchParams.get("model") ?? "";
  const rawSort = searchParams.get("sort") ?? "";
  const sortKey: RunSortKey = (RUN_SORT_KEYS as readonly string[]).includes(rawSort) ? (rawSort as RunSortKey) : "started";
  const sortDirection = searchParams.get("dir") === "asc" ? "asc" : "desc";
  const errorsOnly = searchParams.get("errors") === "1";
  const statuses = errorsOnly ? [...ERROR_RUN_STATUSES] : status ? [status] : [];
  const updateParams = (mutate: (params: URLSearchParams) => void) =>
    setSearchParams((current) => { const next = new URLSearchParams(current); mutate(next); return next; }, { replace: true });

  const { data: agents = [], isError: agentsError } = useQuery({
    queryKey: selectedCompanyId ? queryKeys.agents.list(selectedCompanyId) : ["agents", "__none__"],
    queryFn: () => agentsApi.list(selectedCompanyId!), enabled: Boolean(selectedCompanyId),
  });
  const { data: issues = [], isError: issuesError } = useQuery({
    queryKey: selectedCompanyId ? queryKeys.issues.list(selectedCompanyId) : ["issues", "__none__"],
    queryFn: () => issuesApi.list(selectedCompanyId!), enabled: Boolean(selectedCompanyId),
  });
  const runListOptions = {
    ...(statuses.length > 0 ? { status: statuses } : {}),
    ...(issueId ? { issueId } : {}),
    ...(adapterType ? { adapterType } : {}),
    ...(model ? { model } : {}),
    ...(fromIso ? { from: fromIso } : {}),
    ...(toIso ? { to: toIso } : {}),
  };
  const runsQuery = useQuery({
    queryKey: [
      ...queryKeys.heartbeats(selectedCompanyId ?? "__none__", agentId || undefined),
      "company-runs",
      statuses.join(",") || "__all__",
      issueId || "__all__",
      adapterType || "__all__",
      model || "__all__",
      fromIso ?? "__any__",
      toIso ?? "__any__",
    ],
    queryFn: () => heartbeatsApi.list(selectedCompanyId!, agentId || undefined, RUNS_PAGE_LIMIT, runListOptions),
    enabled: Boolean(selectedCompanyId) && !dateRangeInvalid,
  });
  const adapterTypes = useMemo(
    () => Array.from(new Set([...agents.map((agent) => agent.adapterType), ...(adapterType ? [adapterType] : [])])).sort(),
    [agents, adapterType],
  );
  const loadedRuns = runsQuery.data;
  const models = useMemo(
    () => Array.from(new Set([
      ...(loadedRuns ?? []).map((run) => runMetrics(run).model).filter((value): value is string => Boolean(value)),
      ...(model ? [model] : []),
    ])).sort(),
    [loadedRuns, model],
  );
  const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
  const issueLabels = new Map(issues.map((issue) => [issue.id, issue.identifier ?? issue.id.slice(0, 8)]));
  const failedLookups = [agentsError && "agents", issuesError && "issues"].filter(Boolean).join(" and ");

  if (!selectedCompanyId) return <EmptyState icon={ListVideo} message="Select a company to view runs." />;

  const runs = sortRuns(runsQuery.data ?? [], sortKey, sortDirection);
  const hasFilters = Boolean(agentId || issueId || fromIso || toIso || status || errorsOnly || adapterType || model);
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Runs</h1>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>Agent</span>
          <select
            aria-label="Filter by agent" className={SELECT_CLASS} value={agentId}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value ? params.set("agentId", value) : params.delete("agentId"))); }}
          >
            <option value="">All agents</option>
            {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>Task</span>
          <select
            aria-label="Filter by task" className={SELECT_CLASS} value={issueId}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value ? params.set("issueId", value) : params.delete("issueId"))); }}
          >
            <option value="">All tasks</option>
            {issueId && !issues.some((issue) => issue.id === issueId)
              ? <option value={issueId}>{issueId.slice(0, 8)}</option>
              : null}
            {issues.map((issue) => (
              <option key={issue.id} value={issue.id}>
                {issue.identifier ?? issue.id.slice(0, 8)} {issue.title}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>From</span>
          <input
            type="date" aria-label="Filter from date" className={SELECT_CLASS} value={fromDate}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value ? params.set("from", value) : params.delete("from"))); }}
          />
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>To</span>
          <input
            type="date" aria-label="Filter to date" className={SELECT_CLASS} value={toDate}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value ? params.set("to", value) : params.delete("to"))); }}
          />
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>Status</span>
          <select
            aria-label="Filter by status" className={SELECT_CLASS} disabled={errorsOnly} value={errorsOnly ? "" : status}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value ? params.set("status", value) : params.delete("status"))); }}
          >
            <option value="">All statuses</option>
            {HEARTBEAT_RUN_STATUSES.map((value) => <option key={value} value={value}>{value.replaceAll("_", " ")}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>Adapter</span>
          <select
            aria-label="Filter by adapter" className={SELECT_CLASS} value={adapterType}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value ? params.set("adapterType", value) : params.delete("adapterType"))); }}
          >
            <option value="">All adapters</option>
            {adapterTypes.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>Model</span>
          <select
            aria-label="Filter by model" className={SELECT_CLASS} value={model}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value ? params.set("model", value) : params.delete("model"))); }}
          >
            <option value="">All models</option>
            {models.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>Sort</span>
          <select
            aria-label="Sort by" className={SELECT_CLASS} value={sortKey}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value === "started" ? params.delete("sort") : params.set("sort", value))); }}
          >
            <option value="started">Start time</option>
            <option value="cost">Cost</option>
            <option value="duration">Duration</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <span>Order</span>
          <select
            aria-label="Sort direction" className={SELECT_CLASS} value={sortDirection}
            onChange={(event) => { const value = event.target.value; updateParams((params) => (value === "asc" ? params.set("dir", "asc") : params.delete("dir"))); }}
          >
            <option value="desc">Descending</option>
            <option value="asc">Ascending</option>
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={errorsOnly}
            onChange={(event) => {
              const checked = event.target.checked;
              updateParams((params) => {
                if (checked) { params.set("errors", "1"); params.delete("status"); }
                else params.delete("errors");
              });
            }}
          />
          <span>Errors only</span>
        </label>
      </div>
      {dateRangeInvalid ? (
        <p role="alert" className="text-sm text-destructive">The To date is before the From date. Choose a To date on or after the From date.</p>
      ) : null}
      {failedLookups ? <p role="alert" className="text-sm text-destructive">Could not load the {failedLookups} list; showing short ids.</p> : null}
      {dateRangeInvalid ? null : runsQuery.isLoading ? (
        <div role="status" className="space-y-2">
          <p className="text-sm text-muted-foreground">Loading runs…</p>
          <Skeleton className="h-16 w-full" />
        </div>
      ) : runsQuery.isError ? (
        <p role="alert" className="text-sm text-destructive">Could not load runs.{runsQuery.error instanceof Error ? ` ${runsQuery.error.message}` : ""}</p>
      ) : runs.length === 0 ? (
        <EmptyState icon={ListVideo} title="No runs found"
          message={hasFilters ? "No runs match these filters." : "Runs of the company's agents will appear here."} />
      ) : (
        <ul className="overflow-hidden rounded-lg border border-border">
          {runs.map((run) => {
            const issueId = readRunIssueId(run);
            return <RunRow key={run.id} run={run}
              agentName={agentNames.get(run.agentId) ?? run.agentId.slice(0, 8)}
              issueLabel={issueId ? issueLabels.get(issueId) ?? issueId.slice(0, 8) : null} />;
          })}
        </ul>
      )}
    </div>
  );
}
