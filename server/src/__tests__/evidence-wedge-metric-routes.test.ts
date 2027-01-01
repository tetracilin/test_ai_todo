import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  assets,
  companies,
  createDb,
  externalObjects,
  issueAttachments,
  issueEvidenceLinks,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { evidenceRoutes } from "../routes/evidence.js";
import { evidenceProvenanceService } from "../services/evidence-provenance.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];
const boardActor = (companyId: string): Actor =>
  ({ type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: "operator" }] }) as Actor;
const agentActor = (companyId: string, agentId: string): Actor =>
  ({ type: "agent", companyId, agentId, runId: null, source: "agent_jwt" }) as Actor;

if (!support.supported) {
  console.warn(`Skipping evidence wedge-metric route DB tests on this host: ${support.reason ?? "unsupported environment"}`);
}

const from = new Date("2026-09-01T00:00:00.000Z");
const to = new Date("2026-09-30T23:59:59.999Z");
const path = (companyId: string) => `/api/companies/${companyId}/evidence/wedge-metric`;

function appFor(db: Db, actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", evidenceRoutes(db));
  app.use(errorHandler);
  return app;
}

describe("evidence wedge metric route input guards (no database)", () => {
  // The 400 and 403 gates run before the service touches the database, so they
  // are checked on every host; the embedded-Postgres suite below is skipped
  // where Postgres cannot start (CI runs it).
  const fakeDb = {} as Db;
  const companyId = "00000000-0000-4000-8000-000000000001";
  const otherCompanyId = "00000000-0000-4000-8000-000000000002";

  it("answers 400 with a message for a wrong date, a backwards window or an unknown groupBy", async () => {
    const app = appFor(fakeDb, boardActor(companyId));
    const cases: Array<Record<string, string>> = [
      { from: "not-a-date" },
      { to: "2026-13-45" },
      { from: "2026-09-30T00:00:00.000Z", to: "2026-09-01T00:00:00.000Z" },
      { groupBy: "team" },
      { exclude: "abc" },
      { exclude: "2026-09-10T00:00:00.000Z/" },
      { exclude: "2026-09-10T00:00:00.000Z/not-a-date" },
      { exclude: "2026-09-12T00:00:00.000Z/2026-09-10T00:00:00.000Z" },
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

describeDb("evidence wedge metric route (PC-011 AC3)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let issueCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-evidence-wedge-route-");
    db = createDb(tempDb.connectionString);
  }, 30_000);
  afterEach(async () => {
    await db.delete(issueEvidenceLinks);
    await db.delete(issueAttachments);
    await db.delete(issues);
    await db.delete(assets);
    await db.delete(externalObjects);
    await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seedCompany() {
    const companyId = randomUUID();
    const prefix = `EW${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Wedge Co", issuePrefix: prefix });
    return { companyId, prefix };
  }

  async function seedIssue(companyId: string, prefix: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    issueCounter += 1;
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, title: `Wedge issue ${issueCounter}`, status: "todo", priority: "medium", issueNumber: issueCounter, identifier: `${prefix}-${issueCounter}`, ...overrides });
    return id;
  }

  /** File `count` evidence links on an issue, stamped at `at` (default: inside the window). */
  async function link(companyId: string, issueId: string, count: number, source: "bot" | "manual" | "system", at?: Date) {
    const objects = Array.from({ length: count }, () => ({ id: randomUUID(), companyId, providerKey: "test-provider", objectType: "test-object", externalId: randomUUID() }));
    await db.insert(externalObjects).values(objects);
    await db.insert(issueEvidenceLinks).values(objects.map((object) => ({ id: randomUUID(), companyId, issueId, externalObjectId: object.id, source, ...(at ? { createdAt: at } : {}) })));
  }

  /** File `count` attachments on an issue, stamped at `at` (default: inside the window). */
  async function attach(companyId: string, issueId: string, count: number, source: "bot" | "manual" | "system", at?: Date) {
    const files = Array.from({ length: count }, () => {
      const id = randomUUID();
      return { id, companyId, provider: "test", objectKey: `key-${id}`, contentType: "text/plain", byteSize: 10, sha256: "a".repeat(64) };
    });
    await db.insert(assets).values(files);
    await db.insert(issueAttachments).values(files.map((asset) => ({ id: randomUUID(), companyId, issueId, assetId: asset.id, source, ...(at ? { createdAt: at } : {}) })));
  }

  it("answers the company row for a time range, unchanged from the service when no exclude is given", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    await link(companyId, issueId, 12, "bot", new Date("2026-09-05T10:00:00.000Z"));
    await attach(companyId, issueId, 8, "manual", new Date("2026-09-06T10:00:00.000Z"));

    const res = await request(appFor(db, boardActor(companyId))).get(path(companyId)).query({ from: from.toISOString(), to: to.toISOString() });
    expect(res.status).toBe(200);
    const expected = [{ groupBy: "company", groupKey: companyId, botCount: 12, manualCount: 8, systemCount: 0, otherCount: 0, sampleSize: 20, ratio: 0.6, band: "iterate" }];
    expect(res.body).toEqual(expected);
    // AC4: a caller that gives no exclude window gets the service's own answer.
    expect(res.body).toEqual(await evidenceProvenanceService(db).getWedgeMetric({ companyId, from, to }));
  });

  it("leaves every exclude window out at both ends, and takes repeated windows", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const exFrom = new Date("2026-09-10T00:00:00.000Z");
    const exTo = new Date("2026-09-10T12:00:00.000Z");
    // Both edges of the first window are inside it; 1ms outside either edge is not.
    await link(companyId, issueId, 1, "bot", exFrom);
    await link(companyId, issueId, 1, "bot", exTo);
    await link(companyId, issueId, 2, "bot", new Date("2026-09-10T06:00:00.000Z"));
    await link(companyId, issueId, 1, "system", new Date("2026-09-10T06:00:00.000Z"));
    await link(companyId, issueId, 1, "manual", new Date(exFrom.getTime() - 1));
    await attach(companyId, issueId, 1, "manual", new Date(exTo.getTime() + 1));
    await link(companyId, issueId, 1, "bot", new Date("2026-09-15T00:00:00.000Z"));
    // A second logged window, passed as a repeated `exclude` parameter.
    await link(companyId, issueId, 3, "bot", new Date("2026-09-20T06:00:00.000Z"));

    const res = await request(appFor(db, boardActor(companyId))).get(path(companyId)).query({
      from: from.toISOString(),
      to: to.toISOString(),
      exclude: [`${exFrom.toISOString()}/${exTo.toISOString()}`, "2026-09-20T00:00:00.000Z/2026-09-20T12:00:00.000Z"],
    });
    expect(res.status).toBe(200);
    // The 5 excluded bot acts and the excluded system act land in no count at all.
    expect(res.body[0]).toMatchObject({ botCount: 1, manualCount: 2, systemCount: 0, otherCount: 0, sampleSize: 3 });
  });

  it("calls the band on the remaining counts, so an excluded window can only shrink n", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    await link(companyId, issueId, 11, "bot", new Date("2026-09-05T00:00:00.000Z"));
    await link(companyId, issueId, 1, "manual", new Date("2026-09-05T00:00:00.000Z"));
    // These 3 sit inside the logged downtime window.
    await link(companyId, issueId, 2, "bot", new Date("2026-09-20T00:00:00.000Z"));
    await link(companyId, issueId, 1, "manual", new Date("2026-09-20T00:00:00.000Z"));
    const app = appFor(db, boardActor(companyId));

    const withoutExclude = await request(app).get(path(companyId));
    expect(withoutExclude.status).toBe(200);
    expect(withoutExclude.body[0]).toMatchObject({ botCount: 13, manualCount: 2, sampleSize: 15, band: "pass" });

    const withExclude = await request(app).get(path(companyId)).query({ exclude: "2026-09-19T00:00:00.000Z/2026-09-21T00:00:00.000Z" });
    expect(withExclude.status).toBe(200);
    expect(withExclude.body[0]).toMatchObject({ botCount: 11, manualCount: 1, sampleSize: 12, ratio: 11 / 12, band: "extend_window" });
  });

  it("groups per engineer", async () => {
    const { companyId, prefix } = await seedCompany();
    const anIssue = await seedIssue(companyId, prefix, { assigneeUserId: "engineer-an" });
    const binhIssue = await seedIssue(companyId, prefix, { assigneeUserId: "engineer-binh" });
    await link(companyId, anIssue, 8, "bot");
    await attach(companyId, anIssue, 2, "manual");
    await link(companyId, binhIssue, 1, "bot");
    await attach(companyId, binhIssue, 3, "manual");

    const res = await request(appFor(db, boardActor(companyId))).get(path(companyId)).query({ groupBy: "engineer" });
    expect(res.status).toBe(200);
    expect(res.body.map((row: { groupKey: string; botCount: number; manualCount: number }) => [row.groupKey, row.botCount, row.manualCount])).toEqual([["engineer-an", 8, 2], ["engineer-binh", 1, 3]]);
    expect(res.body[0]).toMatchObject({ groupBy: "engineer", sampleSize: 10, ratio: 0.8, band: "extend_window" });
  });

  it("lets the company's board user read it and gives 403 to another company", async () => {
    const mine = await seedCompany();
    const other = await seedCompany();
    const issueId = await seedIssue(mine.companyId, mine.prefix);
    await link(mine.companyId, issueId, 3, "bot");

    expect((await request(appFor(db, boardActor(mine.companyId))).get(path(mine.companyId))).status).toBe(200);
    expect((await request(appFor(db, boardActor(other.companyId))).get(path(mine.companyId))).status).toBe(403);
  });
});
