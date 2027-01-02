import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  assets, authUsers, companies, createDb, externalObjects,
  issueAttachments, issueEvidenceLinks, issueEvidenceRequirements, issues,
} from "@paperclipai/db";
import { renderWp0Message } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { evidenceDigestRoutes } from "../routes/evidence-digest.js";
import { evidenceDigestService } from "../services/evidence-digest.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];
const boardActor = (companyId: string): Actor => ({ type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: "operator" }] }) as Actor;
const agentActor = (companyId: string, agentId: string): Actor => ({ type: "agent", companyId, agentId, runId: null, source: "agent_jwt" }) as Actor;
const windowEnd = new Date("2027-01-02T08:00:00.000Z");
const inWindow = new Date("2027-01-02T03:00:00.000Z");
const path = (companyId: string) => `/api/companies/${companyId}/evidence/digest-preview`;
function appFor(db: Db, actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", evidenceDigestRoutes(db));
  app.use(errorHandler);
  return app;
}
describe("evidence digest preview route guards (no database)", () => {
  const fakeDb = {} as Db;
  const companyId = "00000000-0000-4000-8000-000000000001";
  const otherCompanyId = "00000000-0000-4000-8000-000000000002";
  it("answers 400 for a wrong date", async () => {
    for (const at of ["not-a-date", "2027-13-45", "2027-02-30", "2027-00-10", "2027-01-02T25:00:00Z"]) {
      const res = await request(appFor(fakeDb, boardActor(companyId))).get(path(companyId)).query({ at });
      expect(res.status, at).toBe(400);
    }
  });
  it("gives 403 to another company's board user and to an agent key", async () => {
    expect((await request(appFor(fakeDb, boardActor(otherCompanyId))).get(path(companyId))).status).toBe(403);
    expect((await request(appFor(fakeDb, agentActor(companyId, randomUUID()))).get(path(companyId))).status).toBe(403);
  });
});
describeDb("evidence digest (WP-0 verb 3)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let issueCounter = 0;
  const build = (companyId: string) => evidenceDigestService(db).build({ companyId, windowEnd });
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-evidence-digest-");
    db = createDb(tempDb.connectionString);
  }, 30_000);
  afterEach(async () => {
    await db.delete(issueEvidenceLinks); await db.delete(issueAttachments); await db.delete(issueEvidenceRequirements);
    await db.delete(issues); await db.delete(assets); await db.delete(externalObjects);
    await db.delete(authUsers); await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });
  async function seedCompany(name = "Digest Co") {
    const companyId = randomUUID();
    const prefix = `DG${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name, issuePrefix: prefix });
    return { companyId, prefix };
  }
  async function seedIssue(companyId: string, prefix: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    issueCounter += 1;
    const id = randomUUID();
    const identifier = overrides.identifier ?? `${prefix}-${issueCounter}`;
    await db.insert(issues).values({ id, companyId, title: `Issue ${issueCounter}`, status: "todo", priority: "medium", issueNumber: issueCounter, identifier, ...overrides });
    return { id, identifier };
  }
  async function seedRequirement(companyId: string, issueId: string, key: string, label: string, overrides: Partial<typeof issueEvidenceRequirements.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(issueEvidenceRequirements).values({ id, companyId, issueId, key, label, ...overrides });
    return id;
  }
  async function seedLinks(companyId: string, issueId: string, count: number, source: "bot" | "manual" | "system", at?: Date, requirementId?: string) {
    const objects = Array.from({ length: count }, () => ({ id: randomUUID(), companyId, providerKey: "test-provider", objectType: "test-object", externalId: randomUUID() }));
    await db.insert(externalObjects).values(objects);
    await db.insert(issueEvidenceLinks).values(objects.map((object) => ({
      id: randomUUID(), companyId, issueId, externalObjectId: object.id, source, ...(requirementId ? { requirementId } : {}), ...(at ? { createdAt: at } : {}),
    })));
  }
  async function seedAttachments(companyId: string, issueId: string, count: number, source: "bot" | "manual" | "system", at?: Date) {
    const files = Array.from({ length: count }, () => ({ id: randomUUID(), companyId, provider: "test", objectKey: `key-${randomUUID()}`, contentType: "image/jpeg", byteSize: 10, sha256: "a".repeat(64) }));
    await db.insert(assets).values(files);
    await db.insert(issueAttachments).values(files.map((asset) => ({ id: randomUUID(), companyId, issueId, assetId: asset.id, source, ...(at ? { createdAt: at } : {}) })));
  }
  it("counts bot and manual links and attachments in the window and leaves system, old and hidden rows out", async () => {
    const { companyId, prefix } = await seedCompany();
    const issue = await seedIssue(companyId, prefix, { title: "Cabinet photo" });
    const hidden = await seedIssue(companyId, prefix, { title: "Hidden issue", hiddenAt: inWindow });
    await seedLinks(companyId, issue.id, 2, "bot", inWindow);
    await seedAttachments(companyId, issue.id, 1, "manual", inWindow);
    await seedLinks(companyId, issue.id, 4, "system", inWindow);
    await seedLinks(companyId, issue.id, 1, "bot", new Date("2027-01-01T07:59:59.000Z"));
    await seedLinks(companyId, hidden.id, 3, "bot", inWindow);
    expect((await build(companyId)).parts.filed).toEqual([
      "Bằng chứng đã nộp trong 24 giờ qua: 3 mục",
      `- ${issue.identifier} Cabinet photo (3): /issues/${issue.identifier}`,
    ]);
  });
  it("names Issues in the open statuses that still miss a required item, with the missing labels", async () => {
    const { companyId, prefix } = await seedCompany();
    const missing = await seedIssue(companyId, prefix, { status: "in_progress", title: "Assembly check" });
    await seedRequirement(companyId, missing.id, "photo", "Ảnh lắp ráp", { position: 0 });
    const filledReq = await seedRequirement(companyId, missing.id, "test", "Báo cáo thử", { position: 1 });
    await seedRequirement(companyId, missing.id, "note", "Biên bản", { position: 2, required: false });
    await seedLinks(companyId, missing.id, 1, "manual", inWindow, filledReq);
    const complete = await seedIssue(companyId, prefix, { status: "in_review", title: "All filled" });
    const completeReq = await seedRequirement(companyId, complete.id, "photo", "Ảnh");
    await seedLinks(companyId, complete.id, 1, "manual", inWindow, completeReq);
    const done = await seedIssue(companyId, prefix, { status: "done", title: "Done issue" });
    await seedRequirement(companyId, done.id, "photo", "Ảnh");
    const hidden = await seedIssue(companyId, prefix, { status: "blocked", title: "Hidden issue", hiddenAt: inWindow });
    await seedRequirement(companyId, hidden.id, "photo", "Ảnh");
    const blocked = await seedIssue(companyId, prefix, { status: "blocked", title: "Blocked issue" });
    await seedRequirement(companyId, blocked.id, "pack", "Ảnh đóng gói");
    // An Issue that cannot start stays in todo (or backlog) and still must be visible.
    const todo = await seedIssue(companyId, prefix, { status: "todo", title: "Cannot start yet" });
    await seedRequirement(companyId, todo.id, "start", "Giấy phép vào cổng", { phase: "before_start" });
    const backlog = await seedIssue(companyId, prefix, { status: "backlog", title: "Backlog gap" });
    await seedRequirement(companyId, backlog.id, "photo", "Ảnh hiện trường");
    // Something filed today, so the digest is not the empty-day line.
    const filedToday = await seedIssue(companyId, prefix, { status: "in_progress", title: "Photo filed" });
    await seedLinks(companyId, filedToday.id, 1, "bot", inWindow);

    const { parts, text } = await build(companyId);
    expect(parts.filed.length).toBeGreaterThan(0);
    expect(parts.blocked[0]).toBe("Issue đang thiếu bằng chứng:");
    const body = parts.blocked.slice(1).join("\n");
    expect(body).toContain(`- ${missing.identifier} Assembly check: Ảnh lắp ráp /issues/${missing.identifier}`);
    expect(body).toContain(`- ${todo.identifier} Cannot start yet: Giấy phép vào cổng /issues/${todo.identifier}`);
    expect(body).toContain(`- ${backlog.identifier} Backlog gap: Ảnh hiện trường /issues/${backlog.identifier}`);
    expect(text).toContain(todo.identifier);
    expect(body).not.toContain("Biên bản");
    expect(body).not.toContain("Báo cáo thử");
    expect(body).toContain(`- ${blocked.identifier} Blocked issue: Ảnh đóng gói /issues/${blocked.identifier}`);
    for (const ref of [complete.identifier, done.identifier, hidden.identifier]) expect(body).not.toContain(ref);
  });
  it("gives the bot share for the company and each engineer over 7 days, with no verdict", async () => {
    const { companyId, prefix } = await seedCompany();
    const userId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Engineer One", email: `${userId}@test.local`, createdAt: windowEnd, updatedAt: windowEnd });
    const issue = await seedIssue(companyId, prefix, { assigneeUserId: userId });
    await seedLinks(companyId, issue.id, 8, "bot", inWindow);
    await seedLinks(companyId, issue.id, 2, "manual", inWindow);
    await seedLinks(companyId, issue.id, 5, "system", inWindow);
    await seedLinks(companyId, issue.id, 3, "bot", new Date(windowEnd.getTime() - 8 * 24 * 60 * 60 * 1000));

    const before = await build(companyId);
    expect(before.parts.share).toContain("Digest Co: 8/10 qua bot chưa đủ 15 mục");
    expect(before.parts.share).toContain("Engineer One: 8/10 qua bot chưa đủ 15 mục");
    for (const band of ["pass", "iterate", "abort", "extend_window"]) expect(before.text).not.toContain(band);
    await seedLinks(companyId, issue.id, 5, "bot", inWindow);
    const after = await build(companyId);
    expect(after.parts.share).toContain("Digest Co: 13/15 qua bot");
    expect(after.parts.share).toContain("Engineer One: 13/15 qua bot");
    expect(after.parts.share.join("\n")).not.toContain("chưa đủ 15 mục");
  });

  it("renders the single empty-day line when nothing was filed in the window", async () => {
    const { companyId, prefix } = await seedCompany();
    const issue = await seedIssue(companyId, prefix);
    await seedLinks(companyId, issue.id, 1, "bot", new Date("2026-12-30T10:00:00.000Z"));
    expect((await build(companyId)).text).toBe(renderWp0Message("digest_empty", { date: "02/01/2027" }));
  });

  it("shows at most 10 Issues per list, says how many remain, and keeps the text within 1900 characters", async () => {
    const { companyId, prefix } = await seedCompany();
    const longTitle = "Kiểm tra thiết bị lắp ráp tại công trình theo biên bản nghiệm thu ".repeat(2).slice(0, 118);
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: randomUUID(), companyId, title: `${longTitle} ${i}`, status: "in_progress", priority: "medium", issueNumber: 9000 + i, identifier: `${prefix}-${9000 + i}`,
    }));
    await db.insert(issues).values(rows);
    await seedLinks(companyId, rows[0]!.id, 1, "bot", inWindow);
    const objects = rows.slice(1).map(() => ({ id: randomUUID(), companyId, providerKey: "test-provider", objectType: "test-object", externalId: randomUUID() }));
    await db.insert(externalObjects).values(objects);
    await db.insert(issueEvidenceLinks).values(objects.map((object, i) => ({ id: randomUUID(), companyId, issueId: rows[i + 1]!.id, externalObjectId: object.id, source: "bot", createdAt: inWindow })));

    const first = await build(companyId);
    expect(first.parts.filed.filter((line) => line.startsWith("- "))).toHaveLength(10);
    expect(first.text).toContain("và 30 Issue khác");
    expect(first.text.length).toBeLessThanOrEqual(1900);
    // Past the character cap: whole trailing lines are cut, never a link.
    for (const row of rows.slice(0, 12)) await seedRequirement(companyId, row.id, "pack", "Ảnh đóng gói và biên bản bàn giao theo từng thiết bị đã lắp đặt");
    const capped = await build(companyId);
    expect(capped.text.length).toBeLessThanOrEqual(1900);
    expect(capped.parts.blocked.filter((line) => line.startsWith("- "))).toHaveLength(10);
    for (const line of capped.text.split("\n").filter((entry) => entry.includes("/issues/"))) expect(line).toMatch(/\/issues\/[A-Za-z0-9-]+$/);
  });

  it("answers { text } on the preview route for the company's board member, scoped by at", async () => {
    const { companyId, prefix } = await seedCompany();
    const issue = await seedIssue(companyId, prefix, { title: "Cabinet photo" });
    await seedLinks(companyId, issue.id, 1, "bot", inWindow);
    const res = await request(appFor(db, boardActor(companyId))).get(path(companyId)).query({ at: windowEnd.toISOString() });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(["text"]);
    expect(res.body.text).toContain(issue.identifier);
    expect(res.body.text).toBe((await build(companyId)).text);
    const empty = await request(appFor(db, boardActor(companyId))).get(path(companyId)).query({ at: "2027-01-05T08:00:00.000Z" });
    expect(empty.body.text).toBe(renderWp0Message("digest_empty", { date: "05/01/2027" }));
  });
});
