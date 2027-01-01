import type { AiAccountsResponse } from "@paperclipai/shared";
import { api } from "./client";

export const aiAccountsApi = {
  list: (companyId: string) => api.get<AiAccountsResponse>(`/companies/${companyId}/ai-accounts`),
};
