import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  costEvents,
  createDb,
  financeEvents,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { HttpError } from "../errors.js";
import { agentService } from "../services/agents.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// These tests protect DELETE /api/agents/:id. Cost, finance and decision ledger
// rows reference the agent (and its runs) without a delete rule, so the delete
// raised SQLSTATE 23503 and the route returned a bare 500. The delete now rolls
// back and answers a typed 409 that tells the caller to pause the agent instead.
describeEmbeddedPostgres("agentService.remove with cost history", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof agentService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-remove-history-");
    db = createDb(tempDb.connectionString);
    svc = agentService(db);
  }, 20_000);

  afterEach(async () => {
    // finance_events references cost_events, which references heartbeat_runs.
    await db.delete(financeEvents);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAgentRun() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Spender",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "succeeded",
    });

    return { companyId, agentId, runId };
  }

  it("answers a 409 for an agent with cost events and keeps the agent, runs and costs", async () => {
    const { companyId, agentId, runId } = await seedCompanyAgentRun();
    const costEventId = randomUUID();
    await db.insert(costEvents).values({
      id: costEventId,
      companyId,
      agentId,
      heartbeatRunId: runId,
      provider: "anthropic",
      model: "claude-opus-4-8",
      costCents: 100,
      occurredAt: new Date(),
    });

    const failure = await svc.remove(agentId).catch((err) => err);
    expect(failure).toBeInstanceOf(HttpError);
    expect(failure).toMatchObject({
      status: 409,
      details: { code: "agent_has_history" },
    });
    expect((failure as HttpError).message).toMatch(/cost or run history/i);
    expect((failure as HttpError).message).toMatch(/pause/i);

    // The transaction rolled back, so nothing was half deleted.
    expect(await db.select().from(agents).where(eq(agents.id, agentId))).toHaveLength(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId))).toHaveLength(1);
    expect(await db.select().from(costEvents).where(eq(costEvents.id, costEventId))).toHaveLength(1);
  });

  it("answers the same 409 when a finance event references the agent", async () => {
    const { companyId, agentId, runId } = await seedCompanyAgentRun();
    const financeEventId = randomUUID();
    await db.insert(financeEvents).values({
      id: financeEventId,
      companyId,
      agentId,
      eventKind: "usage",
      biller: "anthropic",
      amountCents: 100,
      occurredAt: new Date(),
    });

    await expect(svc.remove(agentId)).rejects.toMatchObject({
      status: 409,
      details: { code: "agent_has_history" },
    });

    expect(await db.select().from(agents).where(eq(agents.id, agentId))).toHaveLength(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId))).toHaveLength(1);
    expect(
      await db.select().from(financeEvents).where(eq(financeEvents.id, financeEventId)),
    ).toHaveLength(1);
  });

  it("still deletes an agent without cost, finance or decision history", async () => {
    const { agentId, runId } = await seedCompanyAgentRun();

    const removed = await svc.remove(agentId);
    expect(removed?.id).toBe(agentId);

    expect(await db.select().from(agents).where(eq(agents.id, agentId))).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId))).toHaveLength(0);
  });
});
