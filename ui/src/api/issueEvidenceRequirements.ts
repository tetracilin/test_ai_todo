import type { IssueEvidenceRequirementList } from "@paperclipai/shared";
import { api } from "@/api/client";

export type AssignEvidenceRequirementResult = { id: string; issueId: string; requirementId: string | null };

/** Required evidence of an Issue, and which item each filed link or attachment fills. */
export const issueEvidenceRequirementsApi = {
  list: (issueId: string) => api.get<IssueEvidenceRequirementList>(`/issues/${issueId}/evidence-requirements`),
  assignLink: (issueId: string, linkId: string, requirementId: string | null) =>
    api.patch<AssignEvidenceRequirementResult>(`/issues/${issueId}/evidence-links/${linkId}`, { requirementId }),
  assignAttachment: (issueId: string, attachmentId: string, requirementId: string | null) =>
    api.patch<AssignEvidenceRequirementResult>(`/issues/${issueId}/evidence-attachments/${attachmentId}`, { requirementId }),
};
