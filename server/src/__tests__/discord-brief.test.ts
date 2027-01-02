import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  companies, companyMemberships, createDb, discordUserLinks, externalObjects, issueEvidenceLinks,
  issueEvidenceRequirements, issueRelations, issues, type Db,
} from "@paperclipai/db";
import { renderWp0HelpMessage, renderWp0Message } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { discordIntegrationRoutes } from "../routes/discord-integrations.js";
import { BRIEF_MAX_CHARS, discordBriefService, issueUrl } from "../services/discord-brief.js";
import { triageOriginId } from "../services/discord-capture.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// WP-0 verb 2 (story 9): "tóm tắt" answers with the current Issue, its missing evidence and the next Issue — no model.
const BRIDGE_TOKEN = "test-discord-bridge-token";
const BASE_URL = "https://paperclip.example";
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("discord re-brief (WP-0 verb 2)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app!: express.Express;
  let issueCounter = 0;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-discord-brief-");
    db = createDb(tempDb.connectionString);
  }, 90_000);
  afterAll(async () => { await tempDb?.cleanup(); });
  beforeEach(() => {
    process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN = BRIDGE_TOKEN;
    process.env.PAPERCLIP_DASHBOARD_URL = BASE_URL;
    app = express();
    app.use(express.json());
    app.use("/api", discordIntegrationRoutes(db, { externalStorage: null }));
    app.use(errorHandler);
  });
  afterEach(() => {
    delete process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN;
    delete process.env.PAPERCLIP_DASHBOARD_URL;
  });

  const briefSvc = () => discordBriefService(db);
  async function seedCompany() {
    const companyId = randomUUID();
    const prefix = `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Brief Co", issuePrefix: prefix });
    return companyId;
  }
  async function seedEngineer(companyId: string) {
    const userId = `user-${randomUUID()}`;
    const discordUserId = `discord-${randomUUID()}`;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "member" });
    await db.insert(discordUserLinks).values({ companyId, userId, discordUserId, active: true, primary: true });
    return { companyId, userId, discordUserId };
  }
  async function seedIssue(companyId: string, userId: string | null, overrides: Partial<typeof issues.$inferInsert> = {}) {
    issueCounter += 1;
    const row = { id: randomUUID(), companyId, title: `Việc ${issueCounter}`, status: "todo", priority: "medium",
      issueNumber: issueCounter, identifier: `BR-${issueCounter}`, assigneeUserId: userId, ...overrides };
    await db.insert(issues).values(row);
    return row;
  }
  async function seedRequirement(companyId: string, issueId: string, key: string, overrides: Partial<typeof issueEvidenceRequirements.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(issueEvidenceRequirements).values({ id, companyId, issueId, key, label: key, minCount: 1, required: true,
      phase: "before_done", position: issueCounter++, ...overrides });
    return id;
  }
  async function seedEvidenceLink(companyId: string, issueId: string, requirementId: string | null = null) {
    const externalObjectId = randomUUID();
    await db.insert(externalObjects).values({ id: externalObjectId, companyId, providerKey: "test", objectType: "file", externalId: externalObjectId });
    await db.insert(issueEvidenceLinks).values({ companyId, issueId, externalObjectId, requirementId });
  }
  async function send(who: { discordUserId: string }, content: string) {
    const response = await request(app).post("/api/integrations/discord/dm/inbound")
      .set("Authorization", `Bearer ${BRIDGE_TOKEN}`)
      .send({ discordUserId: who.discordUserId, messageId: `dm-${randomUUID()}`, channelId: "dm-1", content, attachments: [] });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body as { reply: string; linked: boolean };
  }

  it("shows the newest in-progress Issue of this engineer only, and never the bot catch-all or another scope", async () => {
    const companyId = await seedCompany();
    const who = await seedEngineer(companyId);
    const colleague = await seedEngineer(companyId);
    const elsewhere = await seedCompany();
    const older = await seedIssue(companyId, who.userId, { status: "in_progress", updatedAt: new Date("2024-01-01T00:00:00Z"), title: "Thẻ cũ" });
    const newest = await seedIssue(companyId, who.userId, { status: "in_progress", updatedAt: new Date("2024-01-03T00:00:00Z"), title: "Thẻ mới nhất" });
    const hidden = await seedIssue(companyId, who.userId, { status: "in_progress", updatedAt: new Date("2024-01-05T00:00:00Z"), hiddenAt: new Date(), title: "Thẻ ẩn" });
    const theirs = await seedIssue(companyId, colleague.userId, { status: "in_progress", updatedAt: new Date("2024-01-06T00:00:00Z"), title: "Thẻ người khác" });
    const anotherCompany = await seedIssue(elsewhere, who.userId, { status: "in_progress", updatedAt: new Date("2024-01-06T00:00:00Z"), title: "Thẻ công ty khác" });
    const triage = await seedIssue(companyId, who.userId, {
      status: "in_progress", updatedAt: new Date("2024-01-07T00:00:00Z"), originId: triageOriginId(who.userId), title: "Unsorted chat captures",
    });
    const reply = await briefSvc().brief(companyId, who.userId);
    expect(reply).toContain(`Đang làm: thẻ ${newest.identifier} — Thẻ mới nhất`);
    expect(reply).toContain(issueUrl(newest));
    for (const issue of [older, hidden, theirs, anotherCompany, triage]) {
      expect(reply, issue.title).not.toContain(issue.identifier);
      expect(reply, issue.title).not.toContain(issue.title);
    }
  });
  it("picks the next todo Issue by priority then age, skipping one with an open blocker", async () => {
    const companyId = await seedCompany();
    const who = await seedEngineer(companyId);
    const colleague = await seedEngineer(companyId);
    const blocker = await seedIssue(companyId, colleague.userId, { status: "in_progress" });
    const doneBlocker = await seedIssue(companyId, colleague.userId, { status: "done" });
    const cancelledBlocker = await seedIssue(companyId, colleague.userId, { status: "cancelled" });
    const hiddenBlocker = await seedIssue(companyId, colleague.userId, { status: "in_progress", hiddenAt: new Date() });
    await seedIssue(companyId, who.userId, { priority: "low", createdAt: new Date("2023-01-01T00:00:00Z"), title: "Việc thấp" });
    const blocked = await seedIssue(companyId, who.userId, { priority: "critical", createdAt: new Date("2023-01-02T00:00:00Z"), title: "Việc bị chặn" });
    const cancelledBlocked = await seedIssue(companyId, who.userId, { priority: "critical", createdAt: new Date("2023-01-01T10:00:00Z"), title: "Việc bị chặn bởi thẻ huỷ" });
    const hiddenBlocked = await seedIssue(companyId, who.userId, { priority: "critical", createdAt: new Date("2023-01-01T11:00:00Z"), title: "Việc bị chặn bởi thẻ ẩn" });
    const expected = await seedIssue(companyId, who.userId, { priority: "critical", createdAt: new Date("2023-01-03T00:00:00Z"), title: "Việc gấp sớm" });
    await seedIssue(companyId, who.userId, { priority: "critical", createdAt: new Date("2023-01-04T00:00:00Z"), title: "Việc gấp muộn" });
    const unblocked = await seedIssue(companyId, who.userId, { priority: "critical", createdAt: new Date("2023-01-05T00:00:00Z"), title: "Việc gấp hết chặn" });
    await seedIssue(companyId, who.userId, { status: "backlog", priority: "critical", createdAt: new Date("2023-01-01T00:00:00Z"), title: "Việc để sau" });
    await seedIssue(companyId, who.userId, { hiddenAt: new Date(), title: "Việc ẩn" });
    await db.insert(issueRelations).values([
      { companyId, issueId: blocker.id, relatedIssueId: blocked.id, type: "blocks" },
      { companyId, issueId: cancelledBlocker.id, relatedIssueId: cancelledBlocked.id, type: "blocks" },
      { companyId, issueId: hiddenBlocker.id, relatedIssueId: hiddenBlocked.id, type: "blocks" },
      { companyId, issueId: doneBlocker.id, relatedIssueId: unblocked.id, type: "blocks" },
    ]);
    // No in-progress Issue of this engineer: the next Issue is the only one shown.
    expect(await briefSvc().brief(companyId, who.userId)).toBe(renderWp0Message("brief_no_current", {
      card: expected.identifier, title: expected.title, url: issueUrl(expected),
    }));
  });
  it("says there is no open Issue when only closed Issues remain", async () => {
    const companyId = await seedCompany();
    const who = await seedEngineer(companyId);
    await seedIssue(companyId, who.userId, { status: "done", title: "Việc đã xong" });
    await seedIssue(companyId, who.userId, { status: "cancelled", title: "Việc đã huỷ" });
    await seedIssue(companyId, who.userId, { originId: triageOriginId(who.userId), title: "Unsorted chat captures" });
    expect(await briefSvc().brief(companyId, who.userId)).toBe(renderWp0Message("brief_no_open_issue"));
  });
  it("says nothing is ready when open work is backlog, blocked, in review or waits on a blocker", async () => {
    const companyId = await seedCompany();
    const blocker = await seedIssue(companyId, (await seedEngineer(companyId)).userId, { status: "in_progress" });
    const waiting = await seedEngineer(companyId);
    const waitingIssue = await seedIssue(companyId, waiting.userId, { status: "todo" });
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: waitingIssue.id, type: "blocks" });
    const scenarios = [waiting];
    for (const [status, title] of [["backlog", "Việc để sau"], ["blocked", "Việc đang chặn"], ["in_review", "Việc chờ duyệt"]] as const) {
      const who = await seedEngineer(companyId);
      await seedIssue(companyId, who.userId, { status, title });
      scenarios.push(who);
    }
    for (const who of scenarios) {
      const reply = await briefSvc().brief(companyId, who.userId);
      expect(reply).toBe(renderWp0Message("brief_nothing_ready"));
      expect(reply).not.toBe(renderWp0Message("brief_no_open_issue"));
    }
  });
  it("lists each missing required item as one line, and uses the evidence count without requirements", async () => {
    const companyId = await seedCompany();
    const who = await seedEngineer(companyId);
    const bare = await seedEngineer(companyId);
    const current = await seedIssue(companyId, who.userId, { status: "in_progress", title: "Lắp tủ điện" });
    const photos = await seedRequirement(companyId, current.id, "photos", { label: "Ảnh thi công", minCount: 2 });
    const report = await seedRequirement(companyId, current.id, "report", { label: "Biên bản nghiệm thu" });
    await seedRequirement(companyId, current.id, "optional", { label: "Ảnh thêm", required: false });
    await seedEvidenceLink(companyId, current.id, photos);
    const reply = await briefSvc().brief(companyId, who.userId);
    expect(reply).toContain("Bằng chứng:\n- Ảnh thi công: còn thiếu 1\n- Biên bản nghiệm thu: còn thiếu 1");
    for (const text of ["không thiếu bằng chứng", "chưa có bằng chứng nào"]) expect(reply).not.toContain(text);
    await seedEvidenceLink(companyId, current.id, photos);
    await seedEvidenceLink(companyId, current.id, report);
    expect(await briefSvc().brief(companyId, who.userId)).toContain("không thiếu bằng chứng");
    const noRequirements = await seedIssue(companyId, bare.userId, { status: "in_progress", title: "Khảo sát hiện trường" });
    expect(await briefSvc().brief(companyId, bare.userId)).toContain("chưa có bằng chứng nào");
    await seedEvidenceLink(companyId, noRequirements.id);
    expect(await briefSvc().brief(companyId, bare.userId)).toContain("không thiếu bằng chứng");
  });
  it("keeps the reply within one Discord message and collapses extra missing items", async () => {
    const companyId = await seedCompany();
    const who = await seedEngineer(companyId);
    const current = await seedIssue(companyId, who.userId, { status: "in_progress", title: "Nghiệm thu trạm bơm" });
    for (let index = 0; index < 40; index += 1) {
      await seedRequirement(companyId, current.id, `item-${index}`, { label: `Hạng mục kiểm tra hiện trường số ${index}` });
    }
    const reply = await briefSvc().brief(companyId, who.userId);
    expect(reply.length).toBeLessThanOrEqual(BRIEF_MAX_CHARS);
    expect(reply).toMatch(/và \d+ mục khác/u);
    expect(reply).toContain(`Đang làm: thẻ ${current.identifier} — Nghiệm thu trạm bơm`);
    expect(reply).toMatch(/^- Hạng mục kiểm tra hiện trường số \d+: còn thiếu 1$/mu);
  });
  it("answers tóm tắt, tom tat and brief at the DM route and never leaks another user's or another company's Issue", async () => {
    const companyId = await seedCompany();
    const who = await seedEngineer(companyId);
    const colleague = await seedEngineer(companyId);
    const elsewhere = await seedCompany();
    const mine = await seedIssue(companyId, who.userId, { status: "in_progress", title: "Thay tủ điện tầng 3" });
    await seedEvidenceLink(companyId, mine.id);
    const theirs = await seedIssue(companyId, colleague.userId, { status: "in_progress", title: "Việc của đồng nghiệp" });
    const anotherCompany = await seedIssue(elsewhere, who.userId, { status: "in_progress", title: "Việc công ty khác" });
    for (const content of ["tóm tắt", "tom tat", "brief"]) {
      const answer = await send(who, content);
      expect(answer.linked, content).toBe(true);
      expect(answer.reply, content).toContain(`Đang làm: thẻ ${mine.identifier} — Thay tủ điện tầng 3`);
      expect(answer.reply, content).toContain("không thiếu bằng chứng");
      for (const issue of [theirs, anotherCompany]) {
        expect(answer.reply, content).not.toContain(issue.identifier);
        expect(answer.reply, content).not.toContain(issue.title);
      }
    }
    const help = await send(who, "trợ giúp");
    expect(help.reply).toBe(renderWp0HelpMessage());
    expect(help.reply).toContain('- "tóm tắt" — ');
  });
  it("keeps the quickstart appendix word for word with the help message", () => {
    const doc = readFileSync(new URL("../../../technical-spec/fork/WP0-QUICKSTART-VI.md", import.meta.url), "utf8");
    expect(/```text\n([\s\S]*?)\n```/u.exec(doc)?.[1]).toBe(renderWp0HelpMessage());
    expect(doc).toContain("Gõ `tóm tắt` cho bot. Bot trả lời ngay");
  });
});
