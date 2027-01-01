import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, authUsers, companySecretBindings, companySecrets, userSecretDeclarations } from "@paperclipai/db";
import type { AiAccountAgentRef, AiAccountProvider, AiAccountRow, AiAccountsResponse } from "@paperclipai/shared";

export interface AiAccountsViewer { userId: string | null; isAdmin: boolean; }

export interface AiAccountsData {
  agents: Array<{ id: string; name: string; adapterType: string; status: string }>;
  bindings: Array<{ secretId: string; targetId: string; configPath: string }>;
  declarations: Array<{ userSecretDefinitionId: string; targetId: string; configPath: string }>;
  secrets: Array<{
    id: string;
    scope: string;
    ownerUserId: string | null;
    userSecretDefinitionId: string | null;
    name: string;
    status: string;
  }>;
  ownerNames: Record<string, string>;
}

const API_KEY_PROVIDERS: Record<string, AiAccountProvider> = {
  "env.ANTHROPIC_API_KEY": "anthropic",
  "env.OPENAI_API_KEY": "openai",
};
const API_KEY_CONFIG_PATHS = Object.keys(API_KEY_PROVIDERS);
const CLI_LOGIN_ACCOUNTS = [
  { adapterType: "claude_local", provider: "anthropic", name: "Claude CLI login" },
  { adapterType: "codex_local", provider: "openai", name: "Codex CLI login" },
] as const;

function collectUsage(
  rows: Array<{ key: string; targetId: string; configPath: string }>,
  agentIds: Set<string>,
) {
  const byKey = new Map<string, { provider: AiAccountProvider; agentIds: string[] }>();
  for (const row of rows) {
    const provider = API_KEY_PROVIDERS[row.configPath];
    if (!provider || !agentIds.has(row.targetId)) continue;
    const usage = byKey.get(row.key) ?? { provider, agentIds: [] };
    usage.agentIds.push(row.targetId);
    byKey.set(row.key, usage);
  }
  return byKey;
}

export function buildAiAccounts(data: AiAccountsData, viewer: AiAccountsViewer): AiAccountsResponse {
  const agentById = new Map(data.agents.filter((a) => a.status !== "terminated").map((a) => [a.id, a]));
  const agentIds = new Set(agentById.keys());
  const agentRefs = (ids: Iterable<string>): AiAccountAgentRef[] =>
    [...new Set(ids)]
      .flatMap((id) => {
        const agent = agentById.get(id);
        return agent ? [{ id: agent.id, name: agent.name }] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const secrets = data.secrets.filter((s) => s.status !== "deleted");
  const secretById = new Map(secrets.map((s) => [s.id, s]));
  const fixed = { state: "not_checked", lastCheckedAt: null, expiresAt: null, unattendedUse: "check_the_terms" } as const;
  const rows: Array<{ row: AiAccountRow; ownerUserId: string | null }> = [];

  const sharedUsage = collectUsage(
    data.bindings.map((b) => ({ key: b.secretId, targetId: b.targetId, configPath: b.configPath })),
    agentIds,
  );
  for (const [secretId, usage] of sharedUsage) {
    const secret = secretById.get(secretId);
    if (!secret || secret.scope !== "company") continue;
    rows.push({
      ownerUserId: null,
      row: {
        id: `secret:${secret.id}`, provider: usage.provider, authType: "api_key", scope: "company",
        owner: { type: "company" }, name: secret.name, ...fixed, agents: agentRefs(usage.agentIds),
        canManage: viewer.isAdmin,
      },
    });
  }

  const userUsage = collectUsage(
    data.declarations.map((d) => ({
      key: d.userSecretDefinitionId, targetId: d.targetId, configPath: d.configPath,
    })),
    agentIds,
  );
  for (const secret of secrets) {
    if (secret.scope !== "user" || !secret.ownerUserId) continue;
    const usage = secret.userSecretDefinitionId ? userUsage.get(secret.userSecretDefinitionId) : undefined;
    if (!usage) continue;
    const ownerUserId = secret.ownerUserId;
    rows.push({
      ownerUserId,
      row: {
        id: `secret:${secret.id}`, provider: usage.provider, authType: "api_key", scope: "user",
        owner: { type: "user", userId: ownerUserId, name: data.ownerNames[ownerUserId] ?? null },
        name: secret.name, ...fixed, agents: agentRefs(usage.agentIds), canManage: viewer.userId === ownerUserId,
      },
    });
  }

  for (const cli of CLI_LOGIN_ACCOUNTS) {
    const ids = [...agentById.values()].filter((a) => a.adapterType === cli.adapterType).map((a) => a.id);
    if (ids.length === 0) continue;
    rows.push({
      ownerUserId: null,
      row: {
        id: `home:${cli.adapterType}`, provider: cli.provider, authType: "cli_login", scope: "company",
        owner: { type: "company" }, name: cli.name, ...fixed, agents: agentRefs(ids), canManage: viewer.isAdmin,
      },
    });
  }

  const visibleRows = rows.filter(
    ({ row, ownerUserId }) => row.scope === "company" || viewer.isAdmin || viewer.userId === ownerUserId,
  );
  const assigned = new Set(visibleRows.flatMap(({ row }) => row.agents.map((a) => a.id)));
  const unassignedAgents = agentRefs([...agentIds].filter((id) => !assigned.has(id)));
  const accounts = visibleRows
    .map(({ row }) => row)
    .sort((a, b) =>
      Number(a.authType !== "api_key") - Number(b.authType !== "api_key")
      || a.provider.localeCompare(b.provider)
      || a.name.localeCompare(b.name)
      || a.id.localeCompare(b.id),
    );
  return { accounts, unassignedAgents };
}

export function aiAccountsService(db: Db) {
  return {
    listAccounts: async (companyId: string, viewer: AiAccountsViewer): Promise<AiAccountsResponse> => {
      const agentPathFilter = (table: typeof companySecretBindings | typeof userSecretDeclarations) =>
        and(eq(table.companyId, companyId), eq(table.targetType, "agent"), inArray(table.configPath, API_KEY_CONFIG_PATHS));
      const [agentRows, bindingRows, declarationRows, secretRows] = await Promise.all([
        db.select({ id: agents.id, name: agents.name, adapterType: agents.adapterType, status: agents.status })
          .from(agents).where(eq(agents.companyId, companyId)),
        db.select({ secretId: companySecretBindings.secretId, targetId: companySecretBindings.targetId, configPath: companySecretBindings.configPath })
          .from(companySecretBindings).where(agentPathFilter(companySecretBindings)),
        db.select({ userSecretDefinitionId: userSecretDeclarations.userSecretDefinitionId, targetId: userSecretDeclarations.targetId, configPath: userSecretDeclarations.configPath })
          .from(userSecretDeclarations).where(agentPathFilter(userSecretDeclarations)),
        db.select({ id: companySecrets.id, scope: companySecrets.scope, ownerUserId: companySecrets.ownerUserId, userSecretDefinitionId: companySecrets.userSecretDefinitionId, name: companySecrets.name, status: companySecrets.status })
          .from(companySecrets)
          .where(and(eq(companySecrets.companyId, companyId), ne(companySecrets.status, "deleted"))),
      ]);
      const ownerIds = [...new Set(secretRows.flatMap((s) => (s.scope === "user" && s.ownerUserId ? [s.ownerUserId] : [])))];
      const ownerRows = ownerIds.length === 0
        ? []
        : await db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(inArray(authUsers.id, ownerIds));
      const ownerNames = Object.fromEntries(ownerRows.map((row) => [row.id, row.name]));
      return buildAiAccounts(
        { agents: agentRows, bindings: bindingRows, declarations: declarationRows, secrets: secretRows, ownerNames },
        viewer,
      );
    },
  };
}
