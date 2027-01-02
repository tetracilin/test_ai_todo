import type { ApplyIssueTemplateResult, IssueTemplate } from "@paperclipai/shared";
import { api } from "@/api/client";

/** The evidence templates of a company, and giving an Issue the list of one. */
export const issueTemplatesApi = {
  list: (companyId: string) => api.get<IssueTemplate[]>(`/companies/${companyId}/issue-templates`),
  apply: (issueId: string, templateKey: string) =>
    api.post<ApplyIssueTemplateResult>(`/issues/${issueId}/apply-template`, { templateKey }),
};
