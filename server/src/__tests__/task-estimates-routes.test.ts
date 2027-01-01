import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { activityLog, agents, companies, companyMemberships, createDb, instanceSettings, issueEffortActuals, issueEstimates, issues } from "@paperclipai/db";
import { manualEstimateRangeSchema, upsertEffortActualSchema } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { selectEffectiveEstimate, taskEstimateRoutes } from "../routes/task-estimates.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];
const range = { humanLowMinutes: 60, humanLikelyMinutes: 120, humanHighMinutes: 180 };
const boardActor = (companyId?: string): Actor =>
  companyId
    ? ({ type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: "operator" }] } as Actor)
    : ({ type: "board", userId: "board-user", source: "local_implicit", isInstanceAdmin: true } as Actor);
const agentActor = (companyId: string, agentId: string): Actor =>
  ({ type: "agent", companyId, agentId, runId: null, source: "agent_jwt" } as Actor);

describe("task estimate validators", () => {
  it("accepts 0 < low <= likely <= high and rejects any other range", () => {
    expect(manualEstimateRangeSchema.safeParse(range).success).toBe(true);
    expect(manualEstimateRangeSchema.safeParse({ ...range, humanLowMinutes: 0 }).success).toBe(false);
    expect(manualEstimateRangeSchema.safeParse({ ...range, humanLowMinutes: 130 }).success).toBe(false);
    expect(manualEstimateRangeSchema.safeParse({ ...range, humanHighMinutes: 100 }).success).toBe(false);
    expect(manualEstimateRangeSchema.safeParse({ ...range, humanLikelyMinutes: 1.5 }).success).toBe(false);
    const max = 60 * 24 * 365;
    expect(manualEstimateRangeSchema.safeParse({ humanLowMinutes: max, humanLikelyMinutes: max, humanHighMinutes: max }).success).toBe(true);
    expect(manualEstimateRangeSchema.safeParse({ ...range, humanHighMinutes: max + 1 }).success).toBe(false);
    expect(manualEstimateRangeSchema.safeParse({ humanLowMinutes: 1, humanLikelyMinutes: 2, humanHighMinutes: 2_147_483_648 }).success).toBe(false);
    expect(upsertEffortActualSchema.safeParse({ humanMinutes: 720 }).success).toBe(true);
    expect(upsertEffortActualSchema.safeParse({ humanMinutes: -1 }).success).toBe(false);
    expect(upsertEffortActualSchema.safeParse({ humanMinutes: max + 1 }).success).toBe(false);
  });

  it("selects the manual estimate as effective and ignores a failed one", () => {
    const row = (source: string, status = "active") => ({ source, status }) as never;
    expect(selectEffectiveEstimate([row("history"), row("manual")])?.source).toBe("manual");
    expect(selectEffectiveEstimate([row("history")])?.source).toBe("history");
    expect(selectEffectiveEstimate([row("model", "failed")])).toBeNull();
  });
});

describeDb("task estimate routes", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-task-estimates-");
    db = createDb(tempDb.connectionString);
  }, 20_000);
  afterEach(async () => {
    await db.delete(issueEffortActuals);
    await db.delete(issueEstimates);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  function appFor(actor: Actor) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", taskEstimateRoutes(db));
    app.use(errorHandler);
    return app;
  }
  const seedCompany = () => db.insert(companies).values({ name: "Estimates Co", issuePrefix: `ES${randomUUID().slice(0, 6).toUpperCase()}` }).returning().then((r) => r[0]!);
  const seedIssue = (companyId: string) => db.insert(issues).values({ companyId, title: "Estimate me" }).returning().then((r) => r[0]!);
  const seedAgent = (companyId: string) => db.insert(agents).values({ companyId, name: "Estimator", role: "general", status: "idle", adapterType: "codex_local" }).returning().then((r) => r[0]!);
  const enableEstimates = () => instanceSettingsService(db).updateExperimental({ enableTaskEstimates: true });
  const path = (companyId: string, issueId: string) => `/api/companies/${companyId}/issues/${issueId}/estimates`;
  const actualPath = (companyId: string, issueId: string) => `/api/companies/${companyId}/issues/${issueId}/effort-actual`;

  it("answers 404 on every route while the flag is off", async () => {
    const company = await seedCompany();
    const issue = await seedIssue(company.id);
    const app = appFor(boardActor());
    expect((await request(app).get(path(company.id, issue.id))).status).toBe(404);
    expect((await request(app).post(path(company.id, issue.id)).send(range)).status).toBe(404);
    expect((await request(app).put(actualPath(company.id, issue.id)).send({ humanMinutes: 30 })).status).toBe(404);
  });

  it("rejects an invalid range and stores a valid one in minutes", async () => {
    const company = await seedCompany();
    const issue = await seedIssue(company.id);
    await enableEstimates();
    const app = appFor(boardActor());
    const bad = await request(app).post(path(company.id, issue.id)).send({ ...range, humanLowMinutes: 130 });
    expect(bad.status).toBe(400);
    const created = await request(app).post(path(company.id, issue.id)).send({ humanLowMinutes: 480, humanLikelyMinutes: 720, humanHighMinutes: 960 });
    expect(created.status).toBe(201);
    expect(created.body.estimate).toMatchObject({ source: "manual", status: "active", humanLikelyMinutes: 720 });
    const fetched = await request(app).get(path(company.id, issue.id));
    expect(fetched.body.effective.id).toBe(created.body.estimate.id);
  });

  it("appends without overwriting older rows and keeps the manual estimate effective", async () => {
    const company = await seedCompany();
    const issue = await seedIssue(company.id);
    await enableEstimates();
    const app = appFor(boardActor());
    const first = await request(app).post(path(company.id, issue.id)).send(range);
    const second = await request(app).post(path(company.id, issue.id)).send({ humanLowMinutes: 240, humanLikelyMinutes: 360, humanHighMinutes: 480 });
    expect(second.status).toBe(201);
    const rows = await db.select().from(issueEstimates).where(eq(issueEstimates.issueId, issue.id));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === first.body.estimate.id)?.humanLikelyMinutes).toBe(120);
    await db.insert(issueEstimates).values({ companyId: company.id, issueId: issue.id, source: "history", status: "active", humanLowMinutes: 30, humanLikelyMinutes: 45, humanHighMinutes: 60, createdAt: new Date(Date.now() + 60_000) });
    const fetched = await request(app).get(path(company.id, issue.id));
    expect(fetched.body.estimates).toHaveLength(3);
    expect(fetched.body.effective).toMatchObject({ id: second.body.estimate.id, source: "manual" });
  });

  it("denies another company's user and agent and lets a same-company agent read", async () => {
    const company = await seedCompany();
    const other = await seedCompany();
    const issue = await seedIssue(company.id);
    const otherAgent = await seedAgent(other.id);
    const ownAgent = await seedAgent(company.id);
    await enableEstimates();
    expect((await request(appFor(boardActor(other.id))).get(path(company.id, issue.id))).status).toBe(403);
    expect((await request(appFor(agentActor(other.id, otherAgent.id))).post(path(company.id, issue.id)).send(range)).status).toBe(403);
    expect((await request(appFor(agentActor(company.id, ownAgent.id))).get(path(company.id, issue.id))).status).toBe(200);
    const scopedAgent = await seedAgent(company.id);
    const scopedActor = { ...agentActor(company.id, scopedAgent.id), keyScope: { kind: "skill_test" as const, issueId: randomUUID() } };
    expect((await request(appFor(scopedActor)).get(path(company.id, issue.id))).status).toBe(403);
    expect((await request(appFor(scopedActor)).post(path(company.id, issue.id)).send(range)).status).toBe(403);
  });

  it("lets an operator save an estimate and the actual effort when the assignee agent is terminated", async () => {
    const company = await seedCompany();
    const [terminated] = await db.insert(agents).values({ companyId: company.id, name: "Former", role: "general", status: "terminated", adapterType: "codex_local" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Old work", assigneeAgentId: terminated!.id }).returning();
    await enableEstimates();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: "board-user", status: "active", membershipRole: "operator" });
    const app = appFor(boardActor(company.id));
    expect((await request(app).post(path(company.id, issue!.id)).send(range)).status).toBe(201);
    expect((await request(app).put(actualPath(company.id, issue!.id)).send({ humanMinutes: 480 })).status).toBe(200);
  });

  it("logs every write as an activity and saves the effort actual", async () => {
    const company = await seedCompany();
    const issue = await seedIssue(company.id);
    await enableEstimates();
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: "board-user",
      status: "active",
      membershipRole: "operator",
    });
    const app = appFor(boardActor(company.id));
    await request(app).post(path(company.id, issue.id)).send(range);
    const saved = await request(app).put(actualPath(company.id, issue.id)).send({ humanMinutes: 600 });
    expect(saved.status).toBe(200);
    expect(saved.body.actual).toMatchObject({ humanMinutes: 600, authorUserId: "board-user" });
    const updated = await request(app).put(actualPath(company.id, issue.id)).send({ humanMinutes: 300 });
    expect(updated.body.actual.humanMinutes).toBe(300);
    expect((await request(app).get(path(company.id, issue.id))).body.actual.humanMinutes).toBe(300);
    const activities = await db.select().from(activityLog).where(and(eq(activityLog.companyId, company.id), eq(activityLog.entityId, issue.id)));
    expect(activities.map((row) => row.action).sort()).toEqual(["issue.effort_actual_set", "issue.effort_actual_set", "issue.estimate_created"]);
  });
});
