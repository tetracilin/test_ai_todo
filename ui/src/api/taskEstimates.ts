import type { ManualEstimateRange, UpsertEffortActual } from "@paperclipai/shared";
import { api } from "./client";

export interface TaskEstimate {
  id: string;
  source: "manual" | "history" | "model";
  status: "active" | "failed";
  humanLowMinutes: number | null;
  humanLikelyMinutes: number | null;
  humanHighMinutes: number | null;
  agentLowMinutes: number | null;
  agentHighMinutes: number | null;
  confidence: string | null;
}

export interface TaskEffortActual {
  id: string;
  humanMinutes: number;
}

export interface TaskEstimatesResponse {
  estimates: TaskEstimate[];
  effective: TaskEstimate | null;
  actual: TaskEffortActual | null;
}

export const taskEstimatesApi = {
  get: (companyId: string, issueId: string) =>
    api.get<TaskEstimatesResponse>(`/companies/${companyId}/issues/${issueId}/estimates`),
  saveManual: (companyId: string, issueId: string, data: ManualEstimateRange) =>
    api.post<{ estimate: TaskEstimate; effective: TaskEstimate }>(
      `/companies/${companyId}/issues/${issueId}/estimates`,
      data,
    ),
  saveActual: (companyId: string, issueId: string, data: UpsertEffortActual) =>
    api.put<{ actual: TaskEffortActual }>(`/companies/${companyId}/issues/${issueId}/effort-actual`, data),
};
