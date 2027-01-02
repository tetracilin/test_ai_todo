import { api } from "./client";

export type EvidenceWedgeGroupBy = "company" | "engineer" | "work_package";

export type EvidenceWedgeBand = "pass" | "iterate" | "abort" | "extend_window";

export interface EvidenceWedgeMetricRow {
  groupBy: EvidenceWedgeGroupBy;
  groupKey: string | null;
  botCount: number;
  manualCount: number;
  systemCount: number;
  otherCount: number;
  sampleSize: number;
  ratio: number | null;
  band: EvidenceWedgeBand;
}

export interface EvidenceWedgeMetricQuery {
  from?: string;
  to?: string;
  groupBy?: EvidenceWedgeGroupBy;
}

export function getWedgeMetric(
  companyId: string,
  options: EvidenceWedgeMetricQuery = {},
): Promise<EvidenceWedgeMetricRow[]> {
  const params = new URLSearchParams();
  if (options.from) params.set("from", options.from);
  if (options.to) params.set("to", options.to);
  if (options.groupBy) params.set("groupBy", options.groupBy);
  const query = params.toString();
  return api.get<EvidenceWedgeMetricRow[]>(
    `/companies/${companyId}/evidence/wedge-metric${query ? `?${query}` : ""}`,
  );
}

export interface EvidenceOverrideCounts { closedCount: number; overriddenCount: number; withinLimit: boolean | null; }
export interface EvidenceOverrideMetricRow extends EvidenceOverrideCounts { templateKey: string; }
export interface EvidenceOverrideMetricResult { rows: EvidenceOverrideMetricRow[]; total: EvidenceOverrideCounts; }
export interface EvidenceOverrideMetricQuery { from?: string; to?: string; }

export function getOverrideMetric(
  companyId: string,
  options: EvidenceOverrideMetricQuery = {},
): Promise<EvidenceOverrideMetricResult> {
  const params = new URLSearchParams();
  if (options.from) params.set("from", options.from);
  if (options.to) params.set("to", options.to);
  const query = params.toString();
  return api.get<EvidenceOverrideMetricResult>(
    `/companies/${companyId}/evidence/override-metric${query ? `?${query}` : ""}`,
  );
}
