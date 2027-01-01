import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { activityLog, agents, companies, companyMemberships, createDb, estimatorExperience, estimatorSettings, heartbeatRuns, instanceSettings, issueEffortActuals, issueEstimates, issues, projects, userSecretDeclarations, userSecretDefinitions } from "@paperclipai/db";
import { manualEstimateRangeSchema, upsertEffortActualSchema } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { selectEffectiveEstimate, taskEstimateRoutes } from "../routes/task-estimates.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { withBuiltInAgentMarker } from "../services/built-in-agent-metadata.js";
import { issueService } from "../services/issues.js";
import { filterEstimatorInputs, resolveEstimatorInputs, type EstimateProvider } from "../services/task-estimator.js";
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

describe("estimator input filter", () => {
  it("defaults every input on and keeps a switched-off input out of the provider input", () => {
    const all = { who: true, experience: true, description: true, clarity: true, pastRuns: true }, facts = { who: { kind: "user", id: "u1" }, experience: 3, description: "text", clarity: 4, pastRuns: [60] };
    expect(resolveEstimatorInputs(null)).toEqual(all); expect(resolveEstimatorInputs({ description: false, who: "no" })).toMatchObject({ who: true, description: false, pastRuns: true }); expect(filterEstimatorInputs(all, facts)).toEqual(facts);
    for (const key of ["who", "experience", "description", "clarity", "pastRuns"] as const) { const kept = filterEstimatorInputs({ ...all, [key]: false }, facts); expect([key in kept, Object.keys(kept).length]).toEqual([false, 4]); }
    expect(filterEstimatorInputs(all, { description: null, experience: undefined })).toEqual({});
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
    await db.delete(estimatorExperience);
    await db.delete(estimatorSettings);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(userSecretDeclarations);
    await db.delete(userSecretDefinitions);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  function appFor(actor: Actor, provider?: (db: Db) => EstimateProvider) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", taskEstimateRoutes(db, provider, { heartbeat: { wakeup: async () => null } }));
    app.use(errorHandler);
    return app;
  }
  const seedCompany = async (estimatorEnabled = true) => { const company = (await db.insert(companies).values({ name: "Estimates Co", issuePrefix: `ES${randomUUID().slice(0, 6).toUpperCase()}` }).returning())[0]!; if (estimatorEnabled) await db.insert(estimatorSettings).values({ companyId: company.id, enabled: true }); return company; };
  const seedIssue = (companyId: string) => db.insert(issues).values({ companyId, title: "Estimate me" }).returning().then((r) => r[0]!);
  const seedAgent = (companyId: string) => db.insert(agents).values({ companyId, name: "Estimator", role: "general", status: "idle", adapterType: "codex_local" }).returning().then((r) => r[0]!);
  const enableEstimates = () => instanceSettingsService(db).updateExperimental({ enableTaskEstimates: true });
  const path = (companyId: string, issueId: string) => `/api/companies/${companyId}/issues/${issueId}/estimates`;
  const actualPath = (companyId: string, issueId: string) => `/api/companies/${companyId}/issues/${issueId}/effort-actual`;
  const generatePath = (companyId: string, issueId: string) => `${path(companyId, issueId)}/generate`;
  const qualityPath = (companyId: string) => `/api/companies/${companyId}/estimates/quality`;
  const settingsPath = (companyId: string) => `/api/companies/${companyId}/estimator-settings`;
  const experiencePath = (companyId: string) => `/api/companies/${companyId}/estimator-experience`;
  const doneTask = async (companyId: string, patch: Record<string, unknown> = {}) => (await db.insert(issues).values({ companyId, title: "Done", status: "done", completedAt: new Date(), ...patch }).returning())[0]!;
  const addActual = (companyId: string, issueId: string, humanMinutes: number) => db.insert(issueEffortActuals).values({ companyId, issueId, humanMinutes });
  const seedDone = async (companyId: string, humanMinutes: number, patch: Record<string, unknown> = {}) => { const task = await doneTask(companyId, patch); await addActual(companyId, task.id, humanMinutes); return task; };

  it("answers 404 on every route while the flag is off, even with the company switch on", async () => {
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
    await request(app).put(settingsPath(company.id)).send({ enabled: true, minutesPerManDay: 480, allowedInputs: { pastRuns: false } });
    const withoutRuns = await request(app).post(generatePath(company.id, target!.id));
    expect(withoutRuns.body.estimate).toMatchObject({ status: "active", humanLikelyMinutes: 180, agentLowMinutes: null, agentHighMinutes: null });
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

  it("keeps the company switch off by default, lets only an admin change it and gates estimates on it", async () => {
    const company = await seedCompany(false), issue = await seedIssue(company.id); await enableEstimates();
    const defaults = await request(appFor(boardActor(company.id))).get(settingsPath(company.id));
    expect([defaults.status, defaults.body.settings]).toEqual([200, { companyId: company.id, enabled: false, provider: "history", minutesPerManDay: 480, allowedInputs: { who: true, experience: true, description: true, clarity: true, pastRuns: true } }]);
    expect([(await request(appFor(boardActor())).get(settingsPath(company.id))).body.canEdit, defaults.body.canEdit]).toEqual([true, false]);
    expect((await request(appFor(boardActor())).post(generatePath(company.id, issue.id))).status).toBe(404);
    const body = { enabled: true, minutesPerManDay: 480, allowedInputs: { description: false } };
    expect((await request(appFor(boardActor(company.id))).put(settingsPath(company.id)).send(body)).status).toBe(403);
    expect((await request(appFor(agentActor(company.id, (await seedAgent(company.id)).id))).get(settingsPath(company.id))).status).toBe(403);
    const saved = await request(appFor(boardActor())).put(settingsPath(company.id)).send(body);
    expect([saved.status, saved.body.settings.enabled, saved.body.settings.minutesPerManDay, saved.body.settings.allowedInputs.description, saved.body.settings.allowedInputs.who]).toEqual([200, true, 480, false, true]);
    expect((await request(appFor(boardActor())).post(generatePath(company.id, issue.id))).status).toBe(201);
  });
  it("changing man-day hours never alters stored estimate minutes", async () => {
    const company = await seedCompany(), issue = await seedIssue(company.id); await enableEstimates();
    expect((await request(appFor(boardActor())).post(path(company.id, issue.id)).send({ humanLowMinutes: 480, humanLikelyMinutes: 720, humanHighMinutes: 960 })).status).toBe(201);
    expect((await request(appFor(boardActor())).put(settingsPath(company.id)).send({ enabled: true, minutesPerManDay: 360 })).body.settings.minutesPerManDay).toBe(360);
    const rows = await db.select().from(issueEstimates).where(eq(issueEstimates.issueId, issue.id));
    expect(rows[0]).toMatchObject({ humanLowMinutes: 480, humanLikelyMinutes: 720, humanHighMinutes: 960 });
  });
  it("sends the provider only allowed inputs and leaves a switched-off input out", async () => {
    const company = await seedCompany(), [issue] = await db.insert(issues).values({ companyId: company.id, title: "Estimate me", description: "Build the widget", assigneeUserId: "board-user" }).returning(); await enableEstimates();
    let captured: Parameters<EstimateProvider["estimate"]>[0] | null = null;
    const capture: EstimateProvider = { name: "capture", destination: "local", estimate: async (input) => { captured = input; return { provider: "capture", destination: "local", humanLowMinutes: 60, humanLikelyMinutes: 120, humanHighMinutes: 180, agentLowMinutes: null, agentHighMinutes: null, clarity: null, confidence: "low", reasons: ["fake"], openQuestions: [], sampleSize: 5, group: "company" }; } };
    const app = appFor(boardActor(), () => capture);
    const save = (allowedInputs: Record<string, boolean>) => request(appFor(boardActor())).put(settingsPath(company.id)).send({ enabled: true, minutesPerManDay: 480, allowedInputs });
    await save({ description: false, who: false });
    const generated = await request(app).post(generatePath(company.id, issue!.id));
    expect([generated.status, captured!.inputs, Object.keys(captured!.inputs!), generated.body.estimate.inputsUsed.inputs, "description" in captured!.issue, captured!.issue.assigneeUserId, captured!.issue.assigneeAgentId]).toEqual([201, {}, [], [], false, null, null]);
    await save({ description: true });
    captured = null;
    await request(app).post(generatePath(company.id, issue!.id));
    expect([captured!.inputs, captured!.issue.assigneeUserId, "description" in captured!.issue]).toEqual([{ description: "Build the widget" }, null, false]);
    await save({ description: true, who: true });
    captured = null;
    await request(app).post(generatePath(company.id, issue!.id));
    expect([captured!.inputs, captured!.issue.assigneeUserId]).toEqual([{ who: { kind: "user", id: "board-user" }, description: "Build the widget" }, "board-user"]);
  });
  it("merges two concurrent partial saves without re-enabling a switched-off input", async () => {
    const company = await seedCompany(false), app = appFor(boardActor());
    const save = (allowedInputs: Record<string, boolean>) => request(app).put(settingsPath(company.id)).send({ enabled: true, minutesPerManDay: 480, allowedInputs });
    await Promise.all([save({ description: false }), save({ who: false })]);
    const loaded = (await request(app).get(settingsPath(company.id))).body.settings.allowedInputs;
    expect([loaded.description, loaded.who]).toEqual([false, false]);
  });
  it("lets only an admin change an experience level, shows it to the person and logs it without the level", async () => {
    const company = await seedCompany(), other = await seedCompany();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: "board-user", status: "active", membershipRole: "operator" });
    const admin = appFor(boardActor()), member = appFor(boardActor(company.id)), exp = experiencePath(company.id), body = (level: number | null) => ({ subjectType: "user", subjectId: "board-user", level });
    expect((await request(admin).put(exp).send(body(5))).status).toBe(400);
    expect((await request(admin).put(exp).send({ subjectType: "agent", subjectId: "not-a-uuid", level: 2 })).status).toBe(400);
    expect((await request(member).put(exp).send(body(3))).status).toBe(403);
    expect((await request(admin).put(exp).send(body(3))).status).toBe(200);
    expect((await request(member).get(`${exp}/me`)).body).toEqual({ level: 3 });
    expect((await request(appFor(boardActor(other.id))).get(`${exp}/me`)).status).toBe(403);
    const logs = await db.select().from(activityLog).where(and(eq(activityLog.companyId, company.id), eq(activityLog.action, "company.estimator_experience_updated")));
    expect([logs.length, logs[0]!.details, JSON.stringify(logs[0]!.details).includes("level")]).toEqual([1, { subjectType: "user", subjectId: "board-user" }, false]);
    expect((await request(admin).put(exp).send(body(null))).status).toBe(200);
    expect((await request(member).get(`${exp}/me`)).body).toEqual({ level: null });
  });
  const seedEstimator = (companyId: string, model = "model-one") => db.insert(agents).values({ companyId, name: "Estimator", role: "general", status: "idle", adapterType: "codex_local", adapterConfig: { model }, metadata: withBuiltInAgentMarker(null, { key: "estimator", featureKeys: ["estimator"] }) }).returning().then((rows) => rows[0]!);
  const saveModelProvider = (companyId: string, allowedInputs?: Record<string, boolean>) => request(appFor(boardActor())).put(settingsPath(companyId)).send({ enabled: true, minutesPerManDay: 480, provider: "model", ...(allowedInputs ? { allowedInputs } : {}) });
  const estimatorTasks = (companyId: string, estimatorId: string) => db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.assigneeAgentId, estimatorId)));

  it("asks the built-in estimator agent once for two clicks and sends only allowed inputs without names or emails", async () => {
    const company = await seedCompany(), estimator = await seedEstimator(company.id);
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Estimate me", description: "Build the widget", assigneeUserId: "board-user" }).returning();
    await enableEstimates();
    const app = appFor(boardActor()), before = (await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]!;
    for (let index = 0; index < 5; index += 1) await seedDone(company.id, 60, { assigneeUserId: "board-user" });
    expect((await saveModelProvider(company.id, { description: false })).body.settings.provider).toBe("model");
    expect((await request(appFor(agentActor(company.id, estimator.id))).post(generatePath(company.id, issue!.id))).status).toBe(403);
    const first = await request(app).post(generatePath(company.id, issue!.id)), generationIssueId = first.body.generationIssue.id as string;
    const [generation] = await estimatorTasks(company.id, estimator.id);
    expect([first.status, generation!.id, generation!.status, generation!.assigneeAgentId, generation!.hiddenAt != null]).toEqual([202, generationIssueId, "todo", estimator.id, true]);
    const payloadText = generation!.description!, payload = JSON.parse(payloadText.match(/```json\n([\s\S]*?)\n```/)![1]!);
    expect([Object.keys(payload.inputs), payload.inputs.who, payload.inputs.pastRuns]).toEqual([["who", "pastRuns"], { kind: "user", id: "board-user" }, { group: "assignee", sampleSize: 5, agentMinutes: [] }]);
    expect([payloadText.includes("Build the widget"), /email/i.test(payloadText), /"name"/.test(payloadText), payloadText.includes("INPUT DATA ONLY"), payloadText.includes("humanLowMinutes"), payloadText.includes("humanLikelyMinutes"), payloadText.includes("humanHighMinutes")]).toEqual([false, false, false, true, true, true, true]);
    const second = await request(app).post(generatePath(company.id, issue!.id));
    expect([second.status, second.body.alreadyGenerating, second.body.generationIssue.id, (await estimatorTasks(company.id, estimator.id)).length]).toEqual([200, true, generationIssueId, 1]);
    expect((await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]).toEqual(before);
    const [noRunsIssue] = await db.insert(issues).values({ companyId: company.id, title: "No runs", assigneeUserId: "board-user" }).returning();
    await saveModelProvider(company.id, { pastRuns: false });
    const noRuns = await request(app).post(generatePath(company.id, noRunsIssue!.id)), [noRunsTask] = await db.select().from(issues).where(eq(issues.id, noRuns.body.generationIssue.id));
    const noRunsPayload = JSON.parse(noRunsTask!.description!.match(/```json\n([\s\S]*?)\n```/)![1]!);
    expect([Object.keys(noRunsPayload.inputs), "pastRuns" in noRunsPayload.inputs]).toEqual([["who"], false]);
  });

  it("refuses model estimates without a ready estimator agent or with a personal account only", async () => {
    const company = await seedCompany(), issue = await seedIssue(company.id);
    await enableEstimates();
    const app = appFor(boardActor()); await saveModelProvider(company.id);
    const missing = await request(app).post(generatePath(company.id, issue.id));
    expect([missing.status, missing.body.code, missing.body.details.status]).toEqual([422, "estimator_not_configured", "not_provisioned"]);
    const estimator = await seedEstimator(company.id);
    const [definition] = await db.insert(userSecretDefinitions).values({ companyId: company.id, key: "personal-key", name: "Personal key" }).returning();
    await db.insert(userSecretDeclarations).values({ companyId: company.id, userSecretDefinitionId: definition!.id, targetType: "agent", targetId: estimator.id, configPath: "env.ANTHROPIC_API_KEY", envKey: "ANTHROPIC_API_KEY" });
    const refused = await request(app).post(generatePath(company.id, issue.id));
    expect([refused.status, refused.body.code]).toEqual([422, "estimator_account_not_shared"]);
    await db.delete(userSecretDeclarations);
    expect((await request(app).post(generatePath(company.id, issue.id))).status).toBe(202);
  });

  it("lets only the linked run write a schema-checked result and keeps the last estimate on failure, timeout or a blocked task", async () => {
    const company = await seedCompany(), estimator = await seedEstimator(company.id, "model-one");
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Estimate me" }).returning();
    const [other] = await db.insert(agents).values({ companyId: company.id, name: "Other", role: "general", status: "idle", adapterType: "codex_local" }).returning();
    await enableEstimates();
    const app = appFor(boardActor()), before = (await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]!, resultPath = `${path(company.id, issue!.id)}/model-result`;
    await saveModelProvider(company.id);
    const startRun = async () => {
      const generationIssueId = (await request(app).post(generatePath(company.id, issue!.id))).body.generationIssue.id as string;
      const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: estimator.id, status: "running" }).returning();
      await db.update(issues).set({ checkoutRunId: run!.id, status: "in_progress" }).where(eq(issues.id, generationIssueId));
      return { generationIssueId, runId: run!.id };
    };
    const write = (actor: Actor, body: Record<string, unknown>) => request(appFor(actor)).put(resultPath).send(body);
    const valid = (generationIssueId: string) => ({ generationIssueId, humanLowMinutes: 120, humanLikelyMinutes: 240, humanHighMinutes: 480, confidence: "low", reasons: ["parts known"] });
    const runActor = (runId: string) => ({ ...agentActor(company.id, estimator.id), runId }) as Actor;
    const latest = async () => (await request(app).get(path(company.id, issue!.id))).body;
    const first = await startRun();
    expect((await Promise.all([
      write(boardActor(), valid(first.generationIssueId)),
      write(agentActor(company.id, other!.id), valid(first.generationIssueId)),
      write({ ...agentActor(company.id, estimator.id), runId: randomUUID() } as Actor, valid(first.generationIssueId)),
      write(runActor(first.runId), { ...valid(first.generationIssueId), generationIssueId: randomUUID() }),
    ])).map((response) => response.status)).toEqual([403, 403, 403, 403]);
    const writes = await Promise.all([write(runActor(first.runId), valid(first.generationIssueId)), write(runActor(first.runId), valid(first.generationIssueId))]), wrote = writes.find((response) => response.status === 201)!;
    expect(writes.map((response) => response.status).sort()).toEqual([201, 409]);
    expect([wrote.status, wrote.body.estimate.source, wrote.body.estimate.provider, wrote.body.estimate.model, wrote.body.estimate.status, wrote.body.estimate.humanLikelyMinutes, wrote.body.estimate.authorAgentId]).toEqual([201, "model", "estimator", "model-one", "active", 240, estimator.id]);
    expect((await write(runActor(first.runId), valid(first.generationIssueId))).status).toBe(409);
    await db.update(agents).set({ adapterConfig: { model: "model-two" } }).where(eq(agents.id, estimator.id));
    const wrongRun = await startRun();
    expect((await write(runActor(wrongRun.runId), { ...valid(wrongRun.generationIssueId), humanHighMinutes: 60 })).status).toBe(422);
    const afterWrong = await latest(), wrongFailed = afterWrong.estimates.find((row: { status: string }) => row.status === "failed"), failedLogCount = (await db.select().from(activityLog).where(and(eq(activityLog.companyId, company.id), eq(activityLog.action, "issue.estimate_failed"), eq(activityLog.entityId, issue!.id)))).length;
    expect([afterWrong.effective.id, wrongFailed.model, wrongFailed.reasons[0].includes("schema"), failedLogCount > 0]).toEqual([wrote.body.estimate.id, "model-two", true, true]);
    const changedRun = await startRun(), changed = await write(runActor(changedRun.runId), valid(changedRun.generationIssueId));
    expect([changed.status, changed.body.estimate.model, changed.body.estimate.status, (await latest()).effective.id]).toEqual([201, "model-two", "active", changed.body.estimate.id]);
    const timedRun = await startRun();
    await db.update(issues).set({ createdAt: new Date(Date.now() - 6 * 60_000) }).where(eq(issues.id, timedRun.generationIssueId));
    const timedOut = await latest();
    expect([timedOut.effective.id, timedOut.estimates[0].reasons[0].includes("timed out after 5 minutes"), [403, 409].includes((await write(runActor(timedRun.runId), valid(timedRun.generationIssueId))).status), (await estimatorTasks(company.id, estimator.id)).length]).toEqual([changed.body.estimate.id, true, true, 4]);
    const blockedRun = await startRun();
    await issueService(db).update(blockedRun.generationIssueId, { status: "blocked" });
    const afterBlocked = await latest();
    expect([afterBlocked.effective.id, afterBlocked.estimates.some((row: { reasons?: string[] }) => row.reasons?.[0]?.includes("blocked before writing")), (await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]]).toEqual([changed.body.estimate.id, true, before]);
    const otherCompany = await seedCompany(), otherTarget = await seedIssue(otherCompany.id), [forged] = await db.insert(issues).values({ companyId: company.id, title: "Forged" }).returning();
    const forgedText = "```json\n" + JSON.stringify({ kind: "task_estimate", companyId: company.id, issueId: otherTarget.id, generationIssueId: forged!.id, inputs: {}, inputKeys: [] }) + "\n```";
    await db.update(issues).set({ description: forgedText }).where(eq(issues.id, forged!.id)); await issueService(db).update(forged!.id, { status: "blocked" });
    expect((await db.select().from(issueEstimates).where(eq(issueEstimates.issueId, otherTarget.id))).length).toBe(0);
  });
});
