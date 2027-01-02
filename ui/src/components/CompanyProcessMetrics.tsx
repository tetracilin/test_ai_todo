import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { accessApi } from "../api/access";
import { getOverrideMetric, getWedgeMetric, type EvidenceWedgeMetricRow } from "../api/evidenceMetrics";
import { queryKeys } from "../lib/queryKeys";

const MINIMUM_SAMPLE = 15;
const BAND_VERDICT: Record<EvidenceWedgeMetricRow["band"], string> = {
  pass: "Đạt",
  iterate: "Cần cải thiện",
  abort: "Chưa đạt",
  extend_window: "Chưa đủ 15 mục",
};

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function defaultRange(): { from: string; to: string } {
  const today = new Date();
  const start = new Date(today);
  start.setUTCDate(start.getUTCDate() - 6);
  return { from: isoDate(start), to: isoDate(today) };
}

// The route parses plain ISO dates and both bounds are inclusive, so the upper
// bound is the end of the chosen day, not its midnight.
function dayBound(date: string, end: boolean): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  return new Date(`${date}T${end ? "23:59:59.999" : "00:00:00.000"}Z`).toISOString();
}

function verdictFor(row: EvidenceWedgeMetricRow): string {
  if (row.sampleSize < MINIMUM_SAMPLE) return "Chưa đủ 15 mục";
  return BAND_VERDICT[row.band] ?? "Chưa đủ 15 mục";
}

function shareFor(row: EvidenceWedgeMetricRow): string {
  return row.ratio === null ? "-" : `${Math.round(row.ratio * 100)}%`;
}

function overrideVerdict(withinLimit: boolean | null): string {
  if (withinLimit === null) return "-";
  return withinLimit ? "Trong giới hạn" : "Vượt giới hạn 1/5";
}

const dateInputClass =
  "rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm text-foreground outline-none";

export function CompanyProcessMetrics({ companyId }: { companyId: string }) {
  const initial = useMemo(defaultRange, []);
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const range = { from: dayBound(from, false), to: dayBound(to, true) };
  const queryFor = (groupBy: "company" | "engineer") => ({
    queryKey: ["companies", companyId, "evidence-wedge-metric", groupBy, from, to],
    queryFn: () => getWedgeMetric(companyId, { ...range, groupBy }),
    retry: false,
  });
  const companyQuery = useQuery(queryFor("company"));
  const engineerQuery = useQuery(queryFor("engineer"));
  const overrideQuery = useQuery({
    queryKey: ["companies", companyId, "evidence-override-metric", from, to],
    queryFn: () => getOverrideMetric(companyId, range),
    retry: false,
  });
  const overrideRows = overrideQuery.data?.rows ?? [];
  const directoryQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: () => accessApi.listUserDirectory(companyId),
    retry: false,
  });

  const nameById = useMemo(() => {
    const names = new Map<string, string>();
    for (const entry of directoryQuery.data?.users ?? []) {
      const label = entry.user?.name?.trim() || entry.user?.email?.trim();
      if (label) names.set(entry.principalId, label);
    }
    return names;
  }, [directoryQuery.data]);

  const failed = companyQuery.isError || engineerQuery.isError;
  const error = [companyQuery.error, engineerQuery.error].find((e): e is Error => e instanceof Error);
  const loading = [companyQuery, engineerQuery].some((q) => q.isLoading || q.isFetching);
  const engineerLabel = (key: string | null) =>
    key === null ? "Chưa có người phụ trách" : nameById.get(key) ?? "Người dùng không xác định";
  const tableRows = [
    ...(companyQuery.data ?? []).map((row) => ({
      key: `company-${row.groupKey ?? "all"}`,
      label: "Cả nhóm",
      row,
    })),
    ...(engineerQuery.data ?? []).map((row) => ({
      key: `engineer-${row.groupKey ?? "unassigned"}`,
      label: engineerLabel(row.groupKey),
      row,
    })),
  ];

  return (
    <div className="max-w-2xl space-y-4" data-testid="company-settings-process-metrics-section">
      <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Evidence via bot</div>
      <p className="text-xs text-muted-foreground">Tính theo người phụ trách Issue, không phải người gửi tệp.</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          From
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} data-testid="process-metrics-from" className={dateInputClass} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          To
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} data-testid="process-metrics-to" className={dateInputClass} />
        </label>
      </div>
      {directoryQuery.isError ? (
        <p className="text-xs text-destructive" data-testid="process-metrics-directory-error">
          Could not load the user directory, person names may be missing.
          {directoryQuery.error instanceof Error ? ` ${directoryQuery.error.message}` : ""}
        </p>
      ) : null}
      {failed ? (
        <p className="text-xs text-destructive">
          Could not load evidence metrics.{error ? ` ${error.message}` : ""}
        </p>
      ) : loading ? (
        <p className="text-xs text-muted-foreground" data-testid="process-metrics-loading">
          Loading evidence metrics…
        </p>
      ) : tableRows.length === 0 ? (
        <p className="text-xs text-muted-foreground">No evidence in this range.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th className="py-1 pr-2 font-medium">Owner</th>
              <th className="py-1 pr-2 font-medium">Bot</th>
              <th className="py-1 pr-2 font-medium">Manual</th>
              <th className="py-1 pr-2 font-medium">Sample</th>
              <th className="py-1 pr-2 font-medium">Share</th>
              <th className="py-1 font-medium">Result</th>
            </tr>
          </thead>
          <tbody>
            {tableRows.map(({ key, label, row }) => (
              <tr key={key} data-testid="process-metrics-row">
                <td className="py-1 pr-2">{label}</td>
                <td className="py-1 pr-2">{row.botCount}</td>
                <td className="py-1 pr-2">{row.manualCount}</td>
                <td className="py-1 pr-2">{row.sampleSize}</td>
                <td className="py-1 pr-2">{shareFor(row)}</td>
                <td className="py-1">{verdictFor(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="space-y-2">
        <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          Ghi đè yêu cầu bằng chứng theo mẫu
        </div>
        {overrideQuery.isError ? (
          <p className="text-xs text-destructive" data-testid="override-metric-error">
            Không tải được số liệu ghi đè.
            {overrideQuery.error instanceof Error ? ` ${overrideQuery.error.message}` : ""}
          </p>
        ) : overrideQuery.isLoading || overrideQuery.isFetching ? (
          <p className="text-xs text-muted-foreground" data-testid="override-metric-loading">
            Đang tải số liệu ghi đè…
          </p>
        ) : overrideRows.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="override-metric-empty">
            Chưa có Issue nào đóng theo mẫu
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-xs text-muted-foreground">
                <th className="py-1 pr-2 font-medium">Mẫu</th>
                <th className="py-1 pr-2 font-medium">Đã đóng</th>
                <th className="py-1 pr-2 font-medium">Ghi đè</th>
                <th className="py-1 font-medium">Kết quả</th>
              </tr>
            </thead>
            <tbody>
              {overrideRows.map((row) => (
                <tr key={row.templateKey} data-testid="override-metric-row">
                  <td className="py-1 pr-2">{row.templateKey}</td>
                  <td className="py-1 pr-2">{row.closedCount}</td>
                  <td className="py-1 pr-2">{row.overriddenCount}</td>
                  <td className="py-1">{overrideVerdict(row.withinLimit)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
