import express from "express";
import os from "node:os";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { HEARTBEAT_INVOCATION_SOURCES } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { execute } from "../adapters/factory-import/index.js";
import { getServerAdapter } from "../adapters/registry.js";
import { IMPORTED_RUN_BODY_LIMIT } from "../http/body-limits.js";
import { errorHandler } from "../middleware/error-handler.js";
import { heartbeatService } from "../services/heartbeat.ts";
import {
  MAX_TOOL_RESULT_BYTES,
  importedRunService,
  prepareImportedEntries,
  scrubImportedText,
} from "../services/imported-runs.js";
import { getRunLogStore } from "../services/run-log-store.js";

const FAKE_GITHUB_TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2)}`;
const FAKE_SK_KEY = "sk-abcdefghijklmnop1234567890";
const FAKE_PRIVATE_KEY = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";

describe("imported run scrubbing and truncation", () => {
  it("removes secret-shaped values", () => {
    const text = scrubImportedText(`gh ${FAKE_GITHUB_TOKEN} key ${FAKE_SK_KEY}\n${FAKE_PRIVATE_KEY}`);
    expect(text).not.toContain(FAKE_GITHUB_TOKEN);
    expect(text).not.toContain(FAKE_SK_KEY);
    expect(text).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(text).not.toContain("MIIEowIBAAKCAQEA");
  });

  it("truncates a tool result over 256 kB and keeps its original size", () => {
    const big = "x".repeat(MAX_TOOL_RESULT_BYTES + 1000);
    const [entry] = prepareImportedEntries([
      { kind: "tool_result", ts: "2027-01-01T00:00:00Z", toolUseId: "t1", content: big, isError: false },
    ]);
    expect(entry.originalBytes).toBe(MAX_TOOL_RESULT_BYTES + 1000);
    expect(String(entry.content).length).toBeLessThan(big.length);
    expect(String(entry.content)).toContain(`of ${MAX_TOOL_RESULT_BYTES + 1000} bytes`);
  });

  it("leaves a small tool result unchanged", () => {
    const [entry] = prepareImportedEntries([
      { kind: "tool_result", ts: "2027-01-01T00:00:00Z", toolUseId: "t1", content: "ok", isError: false },
    ]);
    expect(entry.content).toBe("ok");
    expect(entry.originalBytes).toBeUndefined();
  });
});

describe("factory_import adapter", () => {
  it("adds the import invocation source", () => {
    expect(HEARTBEAT_INVOCATION_SOURCES).toContain("import");
  });

  it("is registered and its execute returns an error", async () => {
    expect(getServerAdapter("factory_import").type).toBe("factory_import");
    const result = await execute({} as never);
    expect(result.errorCode).toBe("factory_import_not_invokable");
    expect(result.errorMessage).toMatch(/only holds imported runs/);
  });

  it("rejects a body over 8 MB with 413", async () => {
    const app = express();
    app.use("/api/agents/:id/imported-runs", express.json({ limit: IMPORTED_RUN_BODY_LIMIT }));
    app.post("/api/agents/:id/imported-runs", (_req, res) => res.json({ ok: true }));
    const big = JSON.stringify({ blob: "x".repeat(8 * 1024 * 1024 + 10) });
    const res = await request(app)
      .post("/api/agents/abc/imported-runs")
      .set("content-type", "application/json")
      .send(big);
    expect(res.status).toBe(413);
  });

  it("answers an oversized body with 413 through the real error handler", async () => {
    const app = express();
    app.use("/api/agents/:id/imported-runs", express.json({ limit: IMPORTED_RUN_BODY_LIMIT }));
    app.post("/api/agents/:id/imported-runs", (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);
    const big = JSON.stringify({ blob: "x".repeat(8 * 1024 * 1024 + 10) });
    const res = await request(app)
      .post("/api/agents/abc/imported-runs")
      .set("content-type", "application/json")
      .send(big);
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("Request body too large");
  });
});

describe("imported run scrubbing by field name", () => {
  it("redacts values under secret field names", () => {
    const [entry] = prepareImportedEntries([
      {
        kind: "tool_call",
        ts: "2027-01-01T00:00:00Z",
        name: "Http",
        input: { password: "opaque", headers: { Authorization: "Bearer-opaque" }, apiKey: "plain", note: "ok" },
      },
    ]);
    const text = JSON.stringify(entry);
    expect(text).not.toContain("opaque");
    expect(text).not.toContain("plain");
    expect(text).toContain("ok");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("imported run service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    process.env.RUN_LOG_BASE_PATH = mkdtempSync(path.join(os.tmpdir(), "imported-run-logs-"));
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-imported-runs-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(adapterType = "factory_import") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Factory",
      role: "engineer",
      status: "idle",
      adapterType,
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  const body = (over: Record<string, unknown> = {}) => ({
    externalId: "run-1",
    source: "hermes-kanban",
    startedAt: "2027-01-01T10:00:00.000Z",
    endedAt: "2027-01-01T10:05:00.000Z",
    status: "succeeded",
    model: "claude-sonnet-5-5",
    provider: "anthropic",
    usage: { inputTokens: 100, outputTokens: 50, cachedTokens: 10, costUsd: 0.25 },
    entries: [
      { kind: "user", ts: "2027-01-01T10:00:01.000Z", text: "do the thing" },
      { kind: "tool_call", ts: "2027-01-01T10:00:02.000Z", name: "Bash", input: { command: "ls" }, toolUseId: "t1" },
      { kind: "tool_result", ts: "2027-01-01T10:00:03.000Z", toolUseId: "t1", content: "a.txt", isError: false },
      { kind: "assistant", ts: "2027-01-01T10:00:04.000Z", text: "done" },
    ],
    ...over,
  });

  async function readLog(run: typeof heartbeatRuns.$inferSelect) {
    const result = await getRunLogStore().read({ store: "local_file", logRef: run.logRef! }, { limitBytes: 4 * 1024 * 1024 });
    return result.content;
  }

  it("creates one run with status, times, model and usage as sent", async () => {
    const { agentId } = await seed();
    const { created, run } = await importedRunService(db).importRun(agentId, body());
    expect(created).toBe(true);
    expect(run.invocationSource).toBe("import");
    expect(run.status).toBe("succeeded");
    expect(run.startedAt?.toISOString()).toBe("2027-01-01T10:00:00.000Z");
    expect(run.finishedAt?.toISOString()).toBe("2027-01-01T10:05:00.000Z");
    expect(run.usageJson).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 10,
      costUsd: 0.25,
      model: "claude-sonnet-5-5",
      provider: "anthropic",
    });
    const lines = (await readLog(run)).trim().split("\n").map((l) => JSON.parse(l));
    const entries = lines.map((l) => JSON.parse(l.chunk.trim()));
    expect(entries.map((e) => e.kind)).toEqual(["user", "tool_call", "tool_result", "assistant"]);
  });

  it("returns the first run for a repeated externalId", async () => {
    const { agentId } = await seed();
    const svc = importedRunService(db);
    const first = await svc.importRun(agentId, body());
    const second = await svc.importRun(agentId, body({ model: "other" }));
    expect(second.created).toBe(false);
    expect(second.run.id).toBe(first.run.id);
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
  });

  it("rejects an agent that is not factory_import", async () => {
    const { agentId } = await seed("process");
    await expect(importedRunService(db).importRun(agentId, body())).rejects.toMatchObject({ status: 400 });
  });

  it("stores a long tool result truncated with its full size", async () => {
    const { agentId } = await seed();
    const big = "y".repeat(MAX_TOOL_RESULT_BYTES * 2);
    const { run } = await importedRunService(db).importRun(
      agentId,
      body({ entries: [{ kind: "tool_result", ts: "2027-01-01T10:00:03.000Z", toolUseId: "t1", content: big, isError: false }] }),
    );
    const content = await readLog(run);
    expect(content.length).toBeLessThan(MAX_TOOL_RESULT_BYTES * 2);
    expect(content).toContain(`of ${MAX_TOOL_RESULT_BYTES * 2} bytes`);
    expect(content).toContain(`originalBytes`);
  });

  it("keeps secrets out of the run log and events", async () => {
    const { agentId } = await seed();
    const secretText = `${FAKE_GITHUB_TOKEN} ${FAKE_SK_KEY} ${FAKE_PRIVATE_KEY}`;
    const { run } = await importedRunService(db).importRun(
      agentId,
      body({
        branch: `b-${FAKE_GITHUB_TOKEN}`,
        entries: [
          { kind: "assistant", ts: "2027-01-01T10:00:04.000Z", text: secretText },
          { kind: "tool_call", ts: "2027-01-01T10:00:05.000Z", name: "Bash", input: { command: `echo ${FAKE_SK_KEY}` } },
        ],
      }),
    );
    const events = await db.select().from(heartbeatRunEvents).where(eqRun(run.id));
    const haystack = JSON.stringify([await readLog(run), events, run]);
    expect(haystack).not.toContain(FAKE_GITHUB_TOKEN);
    expect(haystack).not.toContain(FAKE_SK_KEY);
    expect(haystack).not.toContain("BEGIN RSA PRIVATE KEY");
  });

  it("links the run to the Issue named by issueRef", async () => {
    const { companyId, agentId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Linked", issueNumber: 429, identifier: "TST-429" });
    const { run } = await importedRunService(db).importRun(agentId, body({ issueRef: 429 }));
    expect((run.contextSnapshot as Record<string, unknown>).issueId).toBe(issueId);
    const listed = await heartbeatService(db).list(companyId, undefined, 10, { issueId });
    expect(listed.map((r) => r.id)).toContain(run.id);
  });

  it("never wakes a factory_import agent", async () => {
    const { agentId } = await seed();
    const run = await heartbeatService(db).wakeup(agentId, { source: "on_demand", triggerDetail: "manual" });
    expect(run).toBeNull();
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
    expect(await heartbeatService(db).tickTimers(new Date("2030-01-01T00:00:00Z"))).toMatchObject({ enqueued: 0 });
  });
});

import { eq } from "drizzle-orm";
function eqRun(runId: string) {
  return eq(heartbeatRunEvents.runId, runId);
}
