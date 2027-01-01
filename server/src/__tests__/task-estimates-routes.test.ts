import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { activityLog, agents, companies, companyMemberships, createDb, heartbeatRuns, instanceSettings, issueEffortActuals, issueEstimates, issues, projects } from "@paperclipai/db";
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
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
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
  const generatePath = (companyId: string, issueId: string) => `${path(companyId, issueId)}/generate`;
  const qualityPath = (companyId: string) => `/api/companies/${companyId}/estimates/quality`;
  const doneTask = async (companyId: string, patch: Record<string, unknown> = {}) => (await db.insert(issues).values({ companyId, title: "Done", status: "done", completedAt: new Date(), ...patch }).returning())[0]!;
  const addActual = (companyId: string, issueId: string, humanMinutes: number) => db.insert(issueEffortActuals).values({ companyId, issueId, humanMinutes });
  const seedDone = async (companyId: string, humanMinutes: number, patch: Record<string, unknown> = {}) => { const task = await doneTask(companyId, patch); await addActual(companyId, task.id, humanMinutes); return task; };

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

  it("estimates from similar finished tasks, keeps the run time apart and keeps manual first", async () => {
    const company = await seedCompany(), agent = await seedAgent(company.id);
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Estimator project" }).returning();
    const [target] = await db.insert(issues).values({ companyId: company.id, title: "Estimate me", status: "in_progress", projectId: project!.id, assigneeAgentId: agent.id }).returning();
    for (const minutes of [60, 120, 180, 240, 300]) {
      const task = await seedDone(company.id, minutes, { projectId: project!.id, assigneeAgentId: agent.id });
      const startedAt = new Date(Date.now() - 60_000);
      await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, startedAt, finishedAt: new Date(startedAt.getTime() + 90 * 60_000), contextSnapshot: { issueId: task.id } });
    }
    expect((await request(appFor(boardActor())).post(generatePath(company.id, target!.id))).status).toBe(404);
    await enableEstimates();
    expect((await request(appFor(agentActor(company.id, agent.id))).post(generatePath(company.id, target!.id))).status).toBe(403);
    const app = appFor(boardActor()), generated = await request(app).post(generatePath(company.id, target!.id));
    expect(generated.status).toBe(201);
    expect(generated.body.estimate).toMatchObject({ source: "history", status: "active", confidence: "low", humanLowMinutes: 180, humanLikelyMinutes: 180, humanHighMinutes: 180, agentLowMinutes: 90, agentHighMinutes: 90 });
    const manual = await request(app).post(path(company.id, target!.id)).send(range);
    expect((await request(app).post(generatePath(company.id, target!.id))).body.effective.id).toBe(manual.body.estimate.id);
  });

  it("never counts hidden tasks or tasks of another company", async () => {
    const company = await seedCompany(), other = await seedCompany(), agent = await seedAgent(company.id), otherAgent = await seedAgent(other.id);
    const [target] = await db.insert(issues).values({ companyId: company.id, title: "Estimate me", status: "in_progress", assigneeAgentId: agent.id }).returning();
    for (let index = 0; index < 4; index += 1) {
      await seedDone(company.id, 60, { assigneeAgentId: agent.id });
      await seedDone(other.id, 600, { assigneeAgentId: otherAgent.id });
    }
    await seedDone(company.id, 600, { assigneeAgentId: agent.id, hiddenAt: new Date() });
    await enableEstimates();
    const generated = await request(appFor(boardActor())).post(generatePath(company.id, target!.id));
    expect(generated.status).toBe(201);
    expect(generated.body.estimate).toMatchObject({ status: "failed", reasons: ["Not enough history (4 tasks)"] });
  });

  it("reports quality from estimates saved before the work started", async () => {
    const company = await seedCompany();
    await enableEstimates();
    const startedAt = new Date(Date.now() - 3600_000), taskA = await seedDone(company.id, 100, { startedAt });
    await db.insert(issueEstimates).values({ companyId: company.id, issueId: taskA.id, source: "history", status: "active", humanLowMinutes: 50, humanLikelyMinutes: 60, humanHighMinutes: 70, createdAt: new Date(startedAt.getTime() - 60_000) });
    await db.insert(issueEstimates).values({ companyId: company.id, issueId: taskA.id, source: "manual", status: "active", humanLowMinutes: 90, humanLikelyMinutes: 100, humanHighMinutes: 110, createdAt: new Date(startedAt.getTime() + 60_000) });
    const taskB = await seedDone(company.id, 200, { startedAt: new Date(Date.now() - 7200_000) });
    await db.insert(issueEstimates).values({ companyId: company.id, issueId: taskB.id, source: "manual", status: "active", humanLowMinutes: 100, humanLikelyMinutes: 120, humanHighMinutes: 140 });
    const quality = await request(appFor(boardActor())).get(qualityPath(company.id));
    expect(quality.status).toBe(200);
    expect(quality.body).toEqual({ error: 1.67, coverage: 0, sampleSize: 1 });
  });

  it("requires company scope to read estimate quality", async () => {
    const company = await seedCompany(), agent = await seedAgent(company.id);
    await enableEstimates();
    const scoped = { ...agentActor(company.id, agent.id), keyScope: { kind: "skill_test" as const, issueId: randomUUID() } };
    expect((await request(appFor(scoped)).get(qualityPath(company.id))).status).toBe(403);
    expect((await request(appFor(agentActor(company.id, agent.id))).get(qualityPath(company.id))).status).toBe(200);
  });

  it("keeps the first similar group when its tasks are older than 200 other completions", async () => {
    const company = await seedCompany(), agent = await seedAgent(company.id);
    const [otherAgent] = await db.insert(agents).values({ companyId: company.id, name: "Other", role: "general", status: "idle", adapterType: "codex_local" }).returning();
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Estimator project" }).returning();
    const [otherProject] = await db.insert(projects).values({ companyId: company.id, name: "Other project" }).returning();
    const [target] = await db.insert(issues).values({ companyId: company.id, title: "Estimate me", status: "in_progress", projectId: project!.id, assigneeAgentId: agent.id }).returning();
    const older = new Date(Date.now() - 30 * 24 * 3600_000);
    for (const minutes of [60, 120, 180, 240, 300]) await seedDone(company.id, minutes, { projectId: project!.id, assigneeAgentId: agent.id, completedAt: older });
    const newer = await db.insert(issues).values(Array.from({ length: 205 }, (_, index) => ({ companyId: company.id, title: `Done ${index}`, status: "done", completedAt: new Date(), projectId: otherProject!.id, assigneeAgentId: otherAgent!.id }))).returning({ id: issues.id });
    await db.insert(issueEffortActuals).values(newer.map((task) => ({ companyId: company.id, issueId: task.id, humanMinutes: 600 })));
    await enableEstimates();
    const generated = await request(appFor(boardActor())).post(generatePath(company.id, target!.id));
    expect(generated.status).toBe(201);
    expect(generated.body.estimate).toMatchObject({ status: "active", humanLikelyMinutes: 180, inputsUsed: { group: "assignee_project", sampleSize: 5 } });
  });

  it("ignores estimates saved after the first start when the task was restarted", async () => {
    const company = await seedCompany();
    await enableEstimates();
    const now = Date.now(), task = await seedDone(company.id, 100, { startedAt: new Date(now - 3600_000) });
    await db.insert(activityLog).values({ companyId: company.id, actorType: "user", actorId: "board-user", action: "issue.updated", entityType: "issue", entityId: task.id, details: { status: "in_progress", _previous: { status: "todo" } }, createdAt: new Date(now - 3 * 3600_000) });
    const saveEstimate = (minutes: [number, number, number], createdAt: Date) => db.insert(issueEstimates).values({ companyId: company.id, issueId: task.id, source: "manual", status: "active", humanLowMinutes: minutes[0], humanLikelyMinutes: minutes[1], humanHighMinutes: minutes[2], createdAt });
    await saveEstimate([90, 100, 110], new Date(now - 3 * 3600_000 - 60_000));
    await saveEstimate([500, 600, 700], new Date(now - 2.5 * 3600_000));
    const quality = await request(appFor(boardActor())).get(qualityPath(company.id));
    expect(quality.status).toBe(200);
    expect(quality.body).toEqual({ error: 1, coverage: 1, sampleSize: 1 });
  });
});
