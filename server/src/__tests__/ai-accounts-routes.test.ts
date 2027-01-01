import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aiAccountsRoutes } from "../routes/ai-accounts.js";
import { errorHandler } from "../middleware/error-handler.js";
import type { AiAccountsData, AiAccountsViewer } from "../services/ai-accounts.js";

const fixtures = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../services/ai-accounts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ai-accounts.js")>();
  return {
    ...actual,
    aiAccountsService: () => ({
      listAccounts: async (companyId: string, viewer: AiAccountsViewer) => {
        const data = fixtures.get(companyId) as AiAccountsData | undefined;
        if (!data) throw new Error(`missing fixture for ${companyId}`);
        return actual.buildAiAccounts(data, viewer);
      },
    }),
  };
});

const SENTINEL = "sk-sentinel-7c1f9e2b4a-never-returned";
const agent = (id: string, name: string, adapterType: string, extra: Record<string, unknown> = {}) =>
  ({ id, name, adapterType, status: "idle", ...extra });

// Extra value/ref/version keys stand in for secret material the loader never selects.
const fixture = () => ({
  agents: [
    agent("agent-claude", "Claude Engineer", "claude_local"),
    agent("agent-codex", "Codex Engineer", "codex_local"),
    agent("agent-shared", "Shared Key Agent", "process"),
    agent("agent-personal", "Personal Key Agent", "process"),
    agent("agent-free", "Unassigned Agent", "process", { adapterConfig: { env: { ANTHROPIC_API_KEY: SENTINEL } } }),
  ],
  bindings: [{ secretId: "secret-shared", targetId: "agent-shared", configPath: "env.ANTHROPIC_API_KEY", value: SENTINEL }],
  declarations: [{ userSecretDefinitionId: "definition-openai", targetId: "agent-personal", configPath: "env.OPENAI_API_KEY" }],
  secrets: [
    { id: "secret-shared", scope: "company", ownerUserId: null, userSecretDefinitionId: null, name: "Shared Anthropic key", status: "active", value: SENTINEL, externalRef: "vault://shared", latestVersion: 3, providerVersionRef: "version-ref-1" },
    { id: "secret-own", scope: "user", ownerUserId: "user-1", userSecretDefinitionId: "definition-openai", name: "Own OpenAI key", status: "active", value: SENTINEL },
    { id: "secret-other", scope: "user", ownerUserId: "user-2", userSecretDefinitionId: "definition-openai", name: "Other OpenAI key", status: "active", value: SENTINEL },
  ],
  ownerNames: { "user-1": "Member One", "user-2": "Member Two" },
});

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).actor = actor; next(); });
  app.use("/api", aiAccountsRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const board = (membershipRole: "admin" | "member") => ({
  type: "board", userId: "user-1", source: "session", companyIds: ["company-1"],
  memberships: [{ companyId: "company-1", status: "active", membershipRole }], isInstanceAdmin: false,
});

function rowsById(res: request.Response) {
  return new Map<string, any>((res.body.accounts as any[]).map((row) => [row.id, row]));
}

describe("ai-accounts routes", () => {
  beforeEach(() => {
    fixtures.clear();
    fixtures.set("company-1", fixture());
  });

  it("lists every account of the company for an admin with the full row shape", async () => {
    const res = await request(createApp(board("admin"))).get("/api/companies/company-1/ai-accounts");
    expect(res.status).toBe(200);
    expect(res.body.unassignedAgents).toEqual([{ id: "agent-free", name: "Unassigned Agent" }]);
    expect(res.body.accounts).toHaveLength(5);
    const rows = rowsById(res);
    expect(rows.get("secret:secret-shared")).toEqual({
      id: "secret:secret-shared", provider: "anthropic", authType: "api_key", scope: "company",
      owner: { type: "company" }, name: "Shared Anthropic key", state: "not_checked",
      lastCheckedAt: null, expiresAt: null, unattendedUse: "check_the_terms",
      agents: [{ id: "agent-shared", name: "Shared Key Agent" }], canManage: true,
    });
    expect(rows.get("secret:secret-own")).toMatchObject({
      provider: "openai", authType: "api_key", scope: "user", canManage: true,
      owner: { type: "user", userId: "user-1", name: "Member One" },
      agents: [{ id: "agent-personal", name: "Personal Key Agent" }],
    });
    expect(rows.get("secret:secret-other")).toMatchObject({
      scope: "user", canManage: false, owner: { type: "user", userId: "user-2", name: "Member Two" },
    });
    expect(rows.get("home:claude_local")).toEqual({
      id: "home:claude_local", provider: "anthropic", authType: "cli_login", scope: "company",
      owner: { type: "company" }, name: "Claude CLI login", state: "not_checked",
      lastCheckedAt: null, expiresAt: null, unattendedUse: "check_the_terms",
      agents: [{ id: "agent-claude", name: "Claude Engineer" }], canManage: true,
    });
    expect(rows.get("home:codex_local")).toMatchObject({
      provider: "openai", authType: "cli_login", scope: "company", canManage: true,
      agents: [{ id: "agent-codex", name: "Codex Engineer" }],
    });
  });

  it("shows a member company rows and only their own personal row", async () => {
    const res = await request(createApp(board("member"))).get("/api/companies/company-1/ai-accounts");
    expect(res.status).toBe(200);
    const rows = rowsById(res);
    expect([...rows.keys()].sort()).toEqual([
      "home:claude_local", "home:codex_local", "secret:secret-own", "secret:secret-shared",
    ]);
    expect(rows.get("secret:secret-shared").canManage).toBe(false);
    expect(rows.get("home:claude_local").canManage).toBe(false);
    expect(rows.get("secret:secret-own").canManage).toBe(true);
    expect(res.body.unassignedAgents).toEqual([{ id: "agent-free", name: "Unassigned Agent" }]);
  });

  it("keeps an agent visible as unassigned when only another member's secret covers it", async () => {
    const base = fixture();
    fixtures.set("company-1", {
      ...base,
      agents: [...base.agents, agent("agent-hidden", "Hidden Key Agent", "process")],
      declarations: [...base.declarations,
        { userSecretDefinitionId: "definition-hidden", targetId: "agent-hidden", configPath: "env.ANTHROPIC_API_KEY" }],
      secrets: [...base.secrets,
        { id: "secret-hidden", scope: "user", ownerUserId: "user-2", userSecretDefinitionId: "definition-hidden", name: "Hidden key", status: "active" }],
    });
    const member = await request(createApp(board("member"))).get("/api/companies/company-1/ai-accounts");
    expect(member.status).toBe(200);
    expect(member.body.unassignedAgents.map((a: any) => a.id)).toContain("agent-hidden");
    const admin = await request(createApp(board("admin"))).get("/api/companies/company-1/ai-accounts");
    expect(admin.body.unassignedAgents.map((a: any) => a.id)).not.toContain("agent-hidden");
  });

  it("refuses another company's id and agent keys", async () => {
    const other = await request(createApp(board("member"))).get("/api/companies/company-2/ai-accounts");
    expect(other.status).toBe(403);
    const agentKey = await request(
      createApp({ type: "agent", agentId: "agent-claude", companyId: "company-1", source: "agent_key" }),
    ).get("/api/companies/company-1/ai-accounts");
    expect(agentKey.status).toBe(403);
  });

  it("never returns a secret value, version material, secret ref or file path", async () => {
    const res = await request(createApp(board("admin"))).get("/api/companies/company-1/ai-accounts");
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(SENTINEL);
    expect(text).not.toMatch(
      /secretId|secretRef|secret_ref|externalRef|providerVersionRef|fingerprint|configPath|latestVersion|adapterConfig|\/root|auth\.json|\.codex|\.claude|~/i,
    );
    const keys: string[] = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") {
        for (const [key, nested] of Object.entries(value)) { keys.push(key); walk(nested); }
      }
    };
    walk(res.body);
    const allowedKeys = new Set([
      "accounts", "unassignedAgents", "id", "provider", "authType", "scope", "owner", "name",
      "state", "lastCheckedAt", "expiresAt", "unattendedUse", "agents", "canManage", "type", "userId",
    ]);
    expect(keys.filter((key) => !allowedKeys.has(key))).toEqual([]);
  });
});
