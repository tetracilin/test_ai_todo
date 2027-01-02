import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, companies, createDb, issueEvidenceRequirements, issues } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { evidenceRoutes } from "../routes/evidence.js";
import { overrideWithinLimit } from "../services/evidence-override-metric.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];
const boardActor = (companyId: string): Actor => ({ type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: "operator" }] }) as Actor;
const agentActor = (companyId: string, agentId: string): Actor => ({ type: "agent", companyId, agentId, runId: null, source: "agent_jwt" }) as Actor;
if (!support.supported) console.warn(`Skipping evidence override-metric route DB tests on this host: ${support.reason ?? "unsupported environment"}`);

const from = new Date("2026-09-01T00:00:00.000Z");
const to = new Date("2026-09-30T23:59:59.999Z");
const inside = new Date("2026-09-10T10:00:00.000Z");
const path = (companyId: string) => `/api/companies/${companyId}/evidence/override-metric`;

function appFor(db: Db, actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", evidenceRoutes(db));
  app.use(errorHandler);
  return app;
}

describe("evidence override metric route input guards (no database)", () => {
  const fakeDb = {} as Db;
  const companyId = "00000000-0000-4000-8000-000000000001";
  const otherCompanyId = "00000000-0000-4000-8000-000000000002";

  it("answers 400 with a message for a wrong date or a backwards window", async () => {
    const app = appFor(fakeDb, boardActor(companyId));
    const cases: Array<Record<string, string>> = [
      { from: "not-a-date" }, { to: "2026-13-45" }, { from: "2026-09-30T00:00:00.000Z", to: "2026-09-01T00:00:00.000Z" },
    ];
    for (const query of cases) {
      const res = await request(app).get(path(companyId)).query(query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body.error, JSON.stringify(query)).toEqual(expect.any(String));
      expect(res.body.error.length, JSON.stringify(query)).toBeGreaterThan(0);
    }
  });
  it("gives 403 to another company's board user and to an agent key", async () => {
    expect((await request(appFor(fakeDb, boardActor(otherCompanyId))).get(path(companyId))).status).toBe(403);
    expect((await request(appFor(fakeDb, agentActor(companyId, randomUUID()))).get(path(companyId))).status).toBe(403);
  });
});

describe("overrideWithinLimit", () => {
  it("calls the limit in whole numbers and returns null when nothing closed", () => {
    expect(overrideWithinLimit(1, 5)).toBe(true); expect(overrideWithinLimit(2, 10)).toBe(true);
    expect(overrideWithinLimit(1, 4)).toBe(false); expect(overrideWithinLimit(0, 0)).toBeNull();
  });
});

describeDb("evidence override metric route (Slice 2 exit gate)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let issueCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-evidence-override-route-"); db = createDb(tempDb.connectionString);
  }, 30_000);
  afterEach(async () => {
    await db.delete(activityLog); await db.delete(issueEvidenceRequirements); await db.delete(issues); await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seedCompany() {
    const companyId = randomUUID();
    const prefix = `EO${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Override Co", issuePrefix: prefix });
    return { companyId, prefix };
  }

  async function seedIssue(companyId: string, prefix: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    issueCounter += 1; const id = randomUUID();
    await db.insert(issues).values({ id, companyId, title: `Override issue ${issueCounter}`, status: "todo", priority: "medium", issueNumber: issueCounter, identifier: `${prefix}-${issueCounter}`, ...overrides });
    return id;
  }

  /** A done Issue closed inside the window, with one requirement row per given template. */
  async function closedIssue(companyId: string, prefix: string, templates: Array<string | null>, overrides: Partial<typeof issues.$inferInsert> = {}) {
    const id = await seedIssue(companyId, prefix, { status: "done", completedAt: inside, ...overrides });
    for (const [index, templateKey] of templates.entries()) {
      await db.insert(issueEvidenceRequirements).values({ companyId, issueId: id, key: `item-${index}-${randomUUID().slice(0, 8)}`, label: "Bằng chứng", templateKey });
    }
    return id;
  }

  async function override(companyId: string, issueId: string, at?: Date) {
    await db.insert(activityLog).values({ companyId, actorType: "user", actorId: "owner-1", action: "issue.evidence_override",
      entityType: "issue", entityId: issueId, details: {}, ...(at ? { createdAt: at } : {}) });
  }

  it("counts 1 of 5 as within the limit and 1 of 4 as over it, once per Issue", async () => {
    const { companyId, prefix } = await seedCompany();
    const overriddenReceipt = await closedIssue(companyId, prefix, ["goods-receipt"]);
    await override(companyId, overriddenReceipt, new Date("2026-08-20T00:00:00.000Z")); // written at the start
    await override(companyId, overriddenReceipt); // second one at the close counts once
    for (let i = 0; i < 4; i++) await closedIssue(companyId, prefix, ["goods-receipt"]);
    const overriddenSoftware = await closedIssue(companyId, prefix, ["software"]);
    await override(companyId, overriddenSoftware);
    for (let i = 0; i < 3; i++) await closedIssue(companyId, prefix, ["software"]);
    const res = await request(appFor(db, boardActor(companyId))).get(path(companyId)).query({ from: from.toISOString(), to: to.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      rows: [
        { templateKey: "goods-receipt", closedCount: 5, overriddenCount: 1, withinLimit: true },
        { templateKey: "software", closedCount: 4, overriddenCount: 1, withinLimit: false },
      ],
      total: { closedCount: 9, overriddenCount: 2, withinLimit: false },
    });
  });
  it("returns no rows and a null limit when nothing closed inside the window", async () => {
    const mine = await seedCompany();
    const other = await seedCompany();
    await closedIssue(mine.companyId, mine.prefix, ["goods-receipt"], { status: "in_progress" }); // reopened
    await closedIssue(mine.companyId, mine.prefix, ["goods-receipt"], { completedAt: new Date("2026-10-05T00:00:00.000Z") });
    await closedIssue(mine.companyId, mine.prefix, [null]); // requirement without a template
    const theirs = await closedIssue(other.companyId, other.prefix, ["goods-receipt"]); // another company's Issue
    await override(other.companyId, theirs);
    const res = await request(appFor(db, boardActor(mine.companyId))).get(path(mine.companyId)).query({ from: from.toISOString(), to: to.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rows: [], total: { closedCount: 0, overriddenCount: 0, withinLimit: null } });
  });
  it("counts an Issue with two templates once in each row and once in total", async () => {
    const { companyId, prefix } = await seedCompany();
    await closedIssue(companyId, prefix, ["alpha", "beta"]);
    const alphaOnly = await closedIssue(companyId, prefix, ["alpha"]);
    await override(companyId, alphaOnly);
    const res = await request(appFor(db, boardActor(companyId))).get(path(companyId)).query({ from: from.toISOString(), to: to.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      rows: [
        { templateKey: "alpha", closedCount: 2, overriddenCount: 1, withinLimit: false },
        { templateKey: "beta", closedCount: 1, overriddenCount: 0, withinLimit: true },
      ],
      total: { closedCount: 2, overriddenCount: 1, withinLimit: false },
    });
  });
});
