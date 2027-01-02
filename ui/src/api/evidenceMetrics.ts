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
