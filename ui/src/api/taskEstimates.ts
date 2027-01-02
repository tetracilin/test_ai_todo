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
  reasons: string[] | null;
  inputsUsed: Record<string, unknown> | null;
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

export interface EstimatorSettings { companyId: string; enabled: boolean; provider: string; minutesPerManDay: number; allowedInputs: Record<string, boolean>; }
export interface EstimatorSettingsUpdate { enabled: boolean; minutesPerManDay: number; allowedInputs?: Record<string, boolean>; }

export const taskEstimatesApi = {
  get: (companyId: string, issueId: string) =>
    api.get<TaskEstimatesResponse>(`/companies/${companyId}/issues/${issueId}/estimates`),
  saveManual: (companyId: string, issueId: string, data: ManualEstimateRange) =>
    api.post<{ estimate: TaskEstimate; effective: TaskEstimate }>(
      `/companies/${companyId}/issues/${issueId}/estimates`,
      data,
    ),
  generate: (companyId: string, issueId: string) =>
    api.post<{ estimate: TaskEstimate; effective: TaskEstimate | null }>(
      `/companies/${companyId}/issues/${issueId}/estimates/generate`,
      {},
    ),
  saveActual: (companyId: string, issueId: string, data: UpsertEffortActual) =>
    api.put<{ actual: TaskEffortActual }>(`/companies/${companyId}/issues/${issueId}/effort-actual`, data),
  getEstimatorSettings: (companyId: string) => api.get<{ settings: EstimatorSettings; canEdit: boolean }>(`/companies/${companyId}/estimator-settings`),
  saveEstimatorSettings: (companyId: string, data: EstimatorSettingsUpdate) => api.put<{ settings: EstimatorSettings }>(`/companies/${companyId}/estimator-settings`, data),
  getMyExperience: (companyId: string) => api.get<{ level: number | null }>(`/companies/${companyId}/estimator-experience/me`),
};
