import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  companies,
  createDb,
  externalObjects,
  issueEvidenceLinks,
  issueEvidenceRequirements,
  issues,
} from "@paperclipai/db";
import type { IssueTemplate } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import {
  applyIssueTemplate,
  getIssueTemplate,
  getTemplateApproval,
  loadIssueTemplates,
} from "../services/issue-templates.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("issue template files", () => {
  it("ships the goods receipt: B1 to B4 required, the supplier log optional, approved by a PM", () => {
    const template = getIssueTemplate("goods-receipt");
    expect(template.approver).toBe("pm");
    expect(template.requirements.map(({ key, required, phase, minCount }) => [key, required, phase, minCount])).toEqual([
      ["packaging_photos", true, "before_done", 1],
      ["unboxing_media", true, "before_done", 1],
      ["certificate_of_origin", true, "before_done", 1],
      ["certificate_of_quality", true, "before_done", 1],
      ["supplier_test_report", true, "before_done", 1],
      ["technical_inspection_media", true, "before_done", 1],
      ["supplier_issue_log", false, "before_done", 1],
    ]);
  });

  it("ships the order request: its document closes the issue, and nobody approves it in the app", () => {
    const template = getIssueTemplate("order-request");
    expect(template.approver).toBeNull();
    expect(template.requirements).toEqual([
      { key: "order_request_document", label: "Đề nghị đặt hàng (ĐNĐH)", minCount: 1, required: true, phase: "before_done" },
      { key: "parts_list_reference", label: "Phiên bản BOM dùng để mua", minCount: 1, required: false, phase: "before_done" },
    ]);
  });

  describe("loader", () => {
    const item = { key: "photos", label: "Ảnh", minCount: 1, required: true, phase: "before_done" };
    const valid = { key: "sample", version: 1, title: "Mẫu", description: "Mẫu thử.", approver: null, requirements: [item] };

    function load(file: string, content: unknown) {
      const dir = mkdtempSync(path.join(tmpdir(), "issue-templates-"));
      try {
        writeFileSync(path.join(dir, file), typeof content === "string" ? content : JSON.stringify(content));
        return loadIssueTemplates(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("reads a valid file", () => {
      expect(load("sample.json", valid)).toEqual([valid]);
    });

    it.each<[string, unknown]>([
      ["broken JSON", "{"],
      ["no version", { ...valid, version: undefined }],
      ["an unknown approver", { ...valid, approver: "ceo" }],
      ["an unknown field", { ...valid, approvers: [] }],
      ["no items", { ...valid, requirements: [] }],
      ["the same item twice", { ...valid, requirements: [item, item] }],
      ["an item count of zero", { ...valid, requirements: [{ ...item, minCount: 0 }] }],
      ["an unknown phase", { ...valid, requirements: [{ ...item, phase: "later" }] }],
      ["an item key that is not an English key", { ...valid, requirements: [{ ...item, key: "Ảnh" }] }],
      ["a key that is not the file name", { ...valid, key: "other" }],
    ])("rejects a file with %s and names it", (_name, content) => {
      expect(() => load("sample.json", content)).toThrow(/Invalid issue template sample\.json/);
    });
  });
});

describeEmbeddedPostgres("applying an issue template", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let issueCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-templates-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(issueEvidenceLinks);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(externalObjects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedIssue(status = "todo") {
    issueCounter += 1;
    const companyId = randomUUID();
    const issuePrefix = `TP${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Template Co",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Delivery 1",
      status,
      priority: "medium",
      issueNumber: issueCounter,
      identifier: `${issuePrefix}-${issueCounter}`,
    });
    return { companyId, issueId };
  }

  function createApp(actor: Record<string, unknown> = { type: "board", source: "local_implicit" }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  const stranger = () => {
    const companyId = randomUUID();
    return createApp({
      type: "board",
      source: "session",
      userId: "stranger",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
    });
  };

  const apply = (issueId: string, templateKey: string, app = createApp()) =>
    request(app).post(`/api/issues/${issueId}/apply-template`).send({ templateKey });

  const entriesOf = (issueId: string) =>
    db.select().from(activityLog).where(and(
      eq(activityLog.entityId, issueId),
      eq(activityLog.action, "issue.template_applied"),
    ));

  it("lists the templates to members of the company only", async () => {
    const { companyId } = await seedIssue();
    const res = await request(createApp()).get(`/api/companies/${companyId}/issue-templates`);
    expect(res.status).toBe(200);
    expect(res.body.map((template: IssueTemplate) => template.key)).toEqual(["goods-receipt", "order-request"]);

    expect((await request(stranger()).get(`/api/companies/${companyId}/issue-templates`)).status).toBe(403);
  });

  it("gives the issue its list, which then holds the close back", async () => {
    const { issueId } = await seedIssue();

    const res = await apply(issueId, "goods-receipt");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ templateKey: "goods-receipt", templateVersion: 1, complete: false });
    expect(res.body.items.map((item: { key: string }) => item.key)).toEqual(
      getIssueTemplate("goods-receipt").requirements.map((requirement) => requirement.key),
    );
    const entries = await entriesOf(issueId);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.details).toMatchObject({ templateKey: "goods-receipt", templateVersion: 1, addedKeys: res.body.addedKeys });

    const close = await request(createApp()).patch(`/api/issues/${issueId}`).send({ status: "done" });
    expect(close.status).toBe(422);
    expect(close.body.details.missing).toHaveLength(6);
  });

  it("closes an order request on its document alone", async () => {
    const { companyId, issueId } = await seedIssue();
    const applied = await apply(issueId, "order-request");
    const externalObjectId = randomUUID();
    await db.insert(externalObjects).values({
      id: externalObjectId, companyId, providerKey: "test-provider", objectType: "test-object", externalId: "document",
    });
    await db.insert(issueEvidenceLinks).values({
      companyId, issueId, externalObjectId, requirementId: applied.body.items[0].id,
    });

    expect((await request(createApp()).patch(`/api/issues/${issueId}`).send({ status: "done" })).status).toBe(200);
  });

  it("changes nothing when it is applied again", async () => {
    const { issueId } = await seedIssue();
    const first = await apply(issueId, "goods-receipt");
    const second = await apply(issueId, "goods-receipt");

    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ...first.body, addedKeys: [] });
    expect(await entriesOf(issueId)).toHaveLength(1);
  });

  it("adds only the new items of a later version, and keeps the items that exist", async () => {
    const { issueId } = await seedIssue();
    const base = { title: "Mẫu", description: "Mẫu thử.", key: "sample", approver: "pm" } as const;
    const item = { minCount: 1, required: true, phase: "before_done" } as const;
    const actor = { actorType: "system", actorId: "test" } as const;
    const applyVersion = (template: IssueTemplate) =>
      db.transaction((tx) => applyIssueTemplate(tx as unknown as typeof db, { issueId, template, actor }, []));

    await applyVersion({ ...base, version: 1, requirements: [
      { ...item, key: "photos", label: "Ảnh" },
      { ...item, key: "old_report", label: "Biên bản cũ" },
    ] });
    const result = await applyVersion({ ...base, version: 2, approver: "director", requirements: [
      { ...item, key: "photos", label: "Ảnh mới", minCount: 5 },
      { ...item, key: "video", label: "Video" },
    ] });

    expect(result.addedKeys).toEqual(["video"]);
    const rows = await db
      .select()
      .from(issueEvidenceRequirements)
      .where(eq(issueEvidenceRequirements.issueId, issueId))
      .orderBy(issueEvidenceRequirements.position);
    expect(rows).toMatchObject([
      { key: "photos", label: "Ảnh", minCount: 1, templateVersion: 1, templateApprover: "pm", position: 0 },
      { key: "old_report", templateVersion: 1, templateApprover: "pm", position: 1 },
      { key: "video", templateKey: "sample", templateVersion: 2, templateApprover: "director", position: 2 },
    ]);
  });

  it("keeps the approver of the template on every row it adds", async () => {
    const { issueId: goodsIssueId } = await seedIssue();
    const { issueId: orderIssueId } = await seedIssue();

    await apply(goodsIssueId, "goods-receipt");
    await apply(orderIssueId, "order-request");

    const goodsRows = await db
      .select()
      .from(issueEvidenceRequirements)
      .where(eq(issueEvidenceRequirements.issueId, goodsIssueId));
    expect(goodsRows.map((row) => row.templateApprover)).toEqual(
      getIssueTemplate("goods-receipt").requirements.map(() => "pm"),
    );
    const orderRows = await db
      .select()
      .from(issueEvidenceRequirements)
      .where(eq(issueEvidenceRequirements.issueId, orderIssueId));
    expect(orderRows.map((row) => row.templateApprover)).toEqual([null, null]);
  });

  it("refuses an approver other than pm or director in the table", async () => {
    const { companyId, issueId } = await seedIssue();
    await expect(db.insert(issueEvidenceRequirements).values({
      companyId,
      issueId,
      key: "photos",
      label: "Ảnh",
      templateApprover: "ceo" as never,
    })).rejects.toThrow();
  });

  describe("getTemplateApproval", () => {
    const actor = { actorType: "system", actorId: "test" } as const;

    it("reads the approver copied onto the Issue, not the template file", async () => {
      const { companyId, issueId } = await seedIssue();
      await apply(issueId, "goods-receipt");

      expect(await getTemplateApproval(db, { companyId, issueId })).toEqual({
        templateKey: "goods-receipt",
        templateVersion: 1,
        approver: "pm",
      });
    });

    it("answers null when no template was applied, and keeps a template with no approver", async () => {
      const { companyId, issueId } = await seedIssue();
      expect(await getTemplateApproval(db, { companyId, issueId })).toBeNull();

      await apply(issueId, "order-request");
      expect(await getTemplateApproval(db, { companyId, issueId })).toEqual({
        templateKey: "order-request",
        templateVersion: 1,
        approver: null,
      });
    });

    it("lets a director row win over a pm row and a pm row over no approver", async () => {
      const { companyId, issueId } = await seedIssue();
      const item = { label: "Ảnh", minCount: 1, required: true, phase: "before_done" } as const;
      const applyVersion = (key: string, approver: "pm" | "director" | null, itemKey: string) =>
        db.transaction((tx) => applyIssueTemplate(tx as unknown as typeof db, {
          issueId,
          template: {
            key,
            version: 1,
            title: "Mẫu",
            description: "Mẫu thử.",
            approver,
            requirements: [{ ...item, key: itemKey }],
          },
          actor,
        }, []));

      await applyVersion("no-approver", null, "first_item");
      await applyVersion("pm-template", "pm", "second_item");
      expect(await getTemplateApproval(db, { companyId, issueId })).toEqual({
        templateKey: "pm-template",
        templateVersion: 1,
        approver: "pm",
      });

      await applyVersion("later-null", null, "third_item");
      expect(await getTemplateApproval(db, { companyId, issueId })).toEqual({
        templateKey: "pm-template",
        templateVersion: 1,
        approver: "pm",
      });

      await applyVersion("director-template", "director", "fourth_item");
      expect(await getTemplateApproval(db, { companyId, issueId })).toEqual({
        templateKey: "director-template",
        templateVersion: 1,
        approver: "director",
      });
    });

    it("answers null for another company's Issue", async () => {
      const { companyId, issueId } = await seedIssue();
      const other = await seedIssue();
      await apply(issueId, "goods-receipt");

      expect(await getTemplateApproval(db, { companyId: other.companyId, issueId })).toBeNull();
      expect(await getTemplateApproval(db, { companyId, issueId })).not.toBeNull();
    });
  });

  it("two calls at the same time add each item once", async () => {
    const { issueId } = await seedIssue();
    const results = await Promise.all([apply(issueId, "goods-receipt"), apply(issueId, "goods-receipt")]);

    expect(results.map((res) => res.status)).toEqual([200, 200]);
    expect(results.map((res) => res.body.addedKeys.length).sort()).toEqual([0, 7]);
  });

  it("is undone with the transaction of its caller", async () => {
    const { issueId } = await seedIssue();
    await expect(db.transaction(async (tx) => {
      await applyIssueTemplate(tx as unknown as typeof db, {
        issueId,
        template: getIssueTemplate("order-request"),
        actor: { actorType: "system", actorId: "test" },
      }, []);
      throw new Error("creating the issue failed");
    })).rejects.toThrow("creating the issue failed");

    expect(await db.select().from(issueEvidenceRequirements)).toHaveLength(0);
    expect(await entriesOf(issueId)).toHaveLength(0);
  });

  it("refuses an unknown template, a closed issue, a bad body and another company", async () => {
    const { issueId } = await seedIssue();
    expect((await apply(issueId, "unknown")).status).toBe(404);
    expect((await apply(issueId, "../goods-receipt")).status).toBe(400);
    expect((await apply(issueId, "goods-receipt", stranger())).status).toBe(404);
    const closed = await seedIssue("done");
    expect((await apply(closed.issueId, "goods-receipt")).status).toBe(409);
    expect(await db.select().from(issueEvidenceRequirements)).toHaveLength(0);
  });
});
