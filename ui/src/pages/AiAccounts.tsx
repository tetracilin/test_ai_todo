import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bot } from "lucide-react";
import type {
  AiAccountAgentRef,
  AiAccountAuthType,
  AiAccountOwner,
  AiAccountProvider,
  AiAccountRow,
  AiAccountScope,
  AiAccountState,
  AiAccountUnattendedUse,
} from "@paperclipai/shared";
import { aiAccountsApi } from "@/api/aiAccounts";
import { ApiError } from "@/api/client";
import { Badge } from "@/components/ui/badge";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";

const PROVIDER_LABELS: Record<AiAccountProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
};

const AUTH_TYPE_LABELS: Record<AiAccountAuthType, string> = {
  api_key: "API key",
  cli_login: "CLI login",
};

const SCOPE_LABELS: Record<AiAccountScope, string> = {
  company: "Shared",
  user: "Personal",
};

const STATE_LABELS: Record<AiAccountState, string> = {
  not_checked: "Not checked",
};

const UNATTENDED_USE_LABELS: Record<AiAccountUnattendedUse, string> = {
  check_the_terms: "Check the terms",
};

function formatOwner(owner: AiAccountOwner): string {
  if (owner.type === "company") return "Company";
  return owner.name ?? "Unknown";
}

function formatDate(value: string | null): string {
  if (!value) return "Unknown";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
}

function formatAgents(agents: AiAccountAgentRef[]): string {
  return agents.length === 0 ? "None" : agents.map((agent) => agent.name).join(", ");
}

function AccountRowView({ account }: { account: AiAccountRow }) {
  return (
    <tr className="border-b border-border last:border-b-0">
      <td className="px-5 py-3 align-top">
        <div>{PROVIDER_LABELS[account.provider]}</div>
        <div className="text-xs text-muted-foreground">{account.name}</div>
      </td>
      <td className="px-5 py-3 align-top">{AUTH_TYPE_LABELS[account.authType]}</td>
      <td className="px-5 py-3 align-top">{SCOPE_LABELS[account.scope]}</td>
      <td className="px-5 py-3 align-top">{formatOwner(account.owner)}</td>
      <td className="px-5 py-3 align-top">
        <Badge variant="outline" className="border-border text-muted-foreground">
          {STATE_LABELS[account.state]}
        </Badge>
      </td>
      <td className="px-5 py-3 align-top">{UNATTENDED_USE_LABELS[account.unattendedUse]}</td>
      <td className="px-5 py-3 align-top text-muted-foreground">
        {formatDate(account.lastCheckedAt)}
      </td>
      <td className="px-5 py-3 align-top text-muted-foreground">{formatDate(account.expiresAt)}</td>
      <td className="px-5 py-3 align-top">{formatAgents(account.agents)}</td>
    </tr>
  );
}

export function AiAccounts() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();

  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "AI accounts" },
    ]);
  }, [selectedCompany?.name, setBreadcrumbs]);

  const accountsQuery = useQuery({
    queryKey: queryKeys.aiAccounts.list(selectedCompanyId ?? ""),
    queryFn: () => aiAccountsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  if (!selectedCompanyId) {
    return <div className="text-sm text-muted-foreground">Select a company to view AI accounts.</div>;
  }

  if (accountsQuery.isLoading) {
    return <div className="text-sm text-muted-foreground">Loading AI accounts…</div>;
  }

  if (accountsQuery.error) {
    const message =
      accountsQuery.error instanceof ApiError && accountsQuery.error.status === 403
        ? "You do not have permission to view AI accounts."
        : accountsQuery.error instanceof Error
          ? accountsQuery.error.message
          : "Failed to load AI accounts.";
    return <div className="text-sm text-destructive">{message}</div>;
  }

  const accounts = accountsQuery.data?.accounts ?? [];
  const unassignedAgents = accountsQuery.data?.unassignedAgents ?? [];

  return (
    <div className="max-w-6xl space-y-8">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Bot className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">AI accounts</h1>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Every AI login and key this company uses, its state and the agents that use it. This view is read
          only and never shows a secret value.
        </p>
      </div>

      <section className="rounded-xl border border-border">
        <div className="space-y-1 px-5 py-4">
          <h2 className="text-sm font-semibold">Accounts</h2>
          <p className="text-sm text-muted-foreground">
            Accounts are shared by the company or personal to one owner.
          </p>
        </div>
        {accounts.length === 0 ? (
          <div className="border-t border-border px-5 py-8 text-sm text-muted-foreground">
            No AI accounts found for this company.
          </div>
        ) : (
          <div className="overflow-x-auto border-t border-border">
            <table className="min-w-full text-left text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th className="px-5 py-3 font-medium text-muted-foreground">Provider</th>
                  <th className="px-5 py-3 font-medium text-muted-foreground">Type</th>
                  <th className="px-5 py-3 font-medium text-muted-foreground">Shared or personal</th>
                  <th className="px-5 py-3 font-medium text-muted-foreground">Owner</th>
                  <th className="px-5 py-3 font-medium text-muted-foreground">State</th>
                  <th className="px-5 py-3 font-medium text-muted-foreground">Unattended use</th>
                  <th className="px-5 py-3 font-medium text-muted-foreground">Last check</th>
                  <th className="px-5 py-3 font-medium text-muted-foreground">End date</th>
                  <th className="px-5 py-3 font-medium text-muted-foreground">Agents</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((account) => (
                  <AccountRowView key={account.id} account={account} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="rounded-xl border border-border">
        <div className="space-y-1 px-5 py-4">
          <h2 className="text-sm font-semibold">Agents without an AI account</h2>
          <p className="text-sm text-muted-foreground">
            These agents do not use any AI login or key listed above.
          </p>
        </div>
        {unassignedAgents.length === 0 ? (
          <div className="border-t border-border px-5 py-6 text-sm text-muted-foreground">
            Every agent uses an AI account.
          </div>
        ) : (
          <ul className="border-t border-border">
            {unassignedAgents.map((agent) => (
              <li key={agent.id} className="border-b border-border px-5 py-3 text-sm last:border-b-0">
                {agent.name}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
