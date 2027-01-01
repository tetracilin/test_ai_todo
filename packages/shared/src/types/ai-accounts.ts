export type AiAccountProvider = "anthropic" | "openai";
export type AiAccountAuthType = "api_key" | "cli_login";
export type AiAccountScope = "company" | "user";
export type AiAccountState = "not_checked";
export type AiAccountUnattendedUse = "check_the_terms";

export type AiAccountOwner =
  | { type: "company" }
  | { type: "user"; userId: string; name: string | null };

export interface AiAccountAgentRef { id: string; name: string; }

export interface AiAccountRow {
  id: string;
  provider: AiAccountProvider;
  authType: AiAccountAuthType;
  scope: AiAccountScope;
  owner: AiAccountOwner;
  name: string;
  state: AiAccountState;
  lastCheckedAt: string | null;
  expiresAt: string | null;
  unattendedUse: AiAccountUnattendedUse;
  agents: AiAccountAgentRef[];
  canManage: boolean;
}

export interface AiAccountsResponse {
  accounts: AiAccountRow[];
  unassignedAgents: AiAccountAgentRef[];
}
