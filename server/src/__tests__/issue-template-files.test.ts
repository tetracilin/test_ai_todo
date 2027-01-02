import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, externalObjects, issueEvidenceLinks, issues } from "@paperclipai/db";
import { issueTemplateSchema, type IssueTemplate } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { getIssueTemplate, loadIssueTemplates } from "../services/issue-templates.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const TEMPLATES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../built-ins/issue-templates");
const TEMPLATE_FILES = readdirSync(TEMPLATES_DIR).filter((file) => file.endsWith(".json")).sort();
const TEMPLATE_KEYS = TEMPLATE_FILES.map((file) => file.replace(/\.json$/, ""));

// [key, title, [[requirementKey, label, minCount, required, phase], ...]]
const CARD_TEMPLATES: Array<[string, string, Array<[string, string, number, boolean, string]>]> = [
  ["fabrication", "Gia công cơ khí", [["drawing_package", "Bộ bản vẽ gửi gia công", 1, true, "before_done"], ["quality_checklist", "Phiếu kiểm tra chất lượng (QC)", 1, true, "before_done"], ["inspection_photos", "Ảnh kiểm tra hàng gia công", 1, true, "before_done"]]],
  ["mechanical-assembly", "Lắp phần cơ khí", [["assembly_media", "Ảnh hoặc video lắp phần cơ khí", 1, true, "before_done"], ["assembly_test_report", "Biên bản kiểm tra (nếu có)", 1, false, "before_done"]]],
  ["wiring", "Đi dây", [["wiring_media", "Ảnh hoặc video đi dây", 1, true, "before_done"], ["wiring_test_report", "Biên bản kiểm tra đi dây (nếu có)", 1, false, "before_done"]]],
  ["power-connection-test", "Test thông điện và kết nối", [["power_test_media", "Ảnh hoặc video test nguồn và kết nối", 1, true, "before_done"], ["power_test_report", "Biên bản test thông điện và kết nối", 1, true, "before_done"]]],
  ["integration", "Tích hợp hệ thống", [["integration_test_report", "Biên bản test tích hợp hệ thống", 1, true, "before_done"]]],
  ["manual", "Viết manual", [["manual_document", "Tài liệu hướng dẫn sử dụng", 1, true, "before_done"], ["source_evidence", "Bằng chứng nguồn đã dùng để viết (liên kết từng mục)", 1, true, "before_done"]]],
  ["factory-acceptance-test", "FAT", [["fat_report", "Biên bản FAT", 1, true, "before_done"], ["customer_sign_off", "Xác nhận của khách hàng (email hoặc biên bản đã ký)", 1, true, "before_done"]]],
  ["software", "Phát triển phần mềm, firmware", [["brief", "Tài liệu mô tả: lưu đồ, đặc tả yêu cầu hoặc PUC", 1, true, "before_start"], ["commit", "Commit mã nguồn", 1, true, "before_done"], ["demo", "Demo (ảnh, video hoặc liên kết)", 1, true, "before_done"], ["software_test_report", "Báo cáo kiểm thử", 1, true, "before_done"]]],
  ["screen-design", "Thiết kế màn hình", [["screen_design_link", "Liên kết thiết kế màn hình", 1, true, "before_done"]]],
  ["business-use-case", "Viết BUC", [["buc_document", "Tài liệu BUC", 1, true, "before_done"]]],
  ["product-use-case", "Viết PUC", [["puc_document", "Tài liệu PUC", 1, true, "before_done"]]],
  ["parts-list", "Danh mục vật tư (BOM) theo phiên bản", [["parts_list", "File BOM, tên tệp ghi rõ số phiên bản", 1, true, "before_done"], ["change_reason", "Lý do thay đổi so với phiên bản trước", 1, false, "before_done"]]],
  ["design-dossier-section", "Mục hồ sơ thiết kế", [["section_record", "Dòng Teable của mục hồ sơ", 1, true, "before_done"], ["section_document", "Tài liệu đã xuất (nếu có)", 1, false, "before_done"]]],
  ["wiring-diagram", "Sơ đồ đi dây", [["wiring_diagram", "Sơ đồ đi dây", 1, true, "before_done"], ["wiring_parts", "Phần BOM cho đi dây", 1, true, "before_done"]]],
  ["mechanical-design", "Thiết kế cơ khí", [["mechanical_parts_list", "BOM cơ khí", 1, true, "before_done"], ["model_3d", "Bản vẽ 3D", 1, true, "before_done"], ["drawing_2d", "Bản vẽ 2D", 1, true, "before_done"]]],
  ["design-handover", "Chốt và bàn giao thiết kế", [["handover_package", "Bộ hồ sơ bàn giao thiết kế", 1, true, "before_done"]]],
];

// The approvers of the 17 files of this card; goods-receipt is pinned in issue-templates.test.ts.
const CARD_APPROVERS: Array<[string, "pm" | "director" | null]> = [
  ["fabrication", "pm"],
  ["mechanical-assembly", "pm"],
  ["wiring", "pm"],
  ["power-connection-test", "pm"],
  ["design-handover", "director"],
  ["integration", null],
  ["manual", null],
  ["factory-acceptance-test", null],
  ["software", null],
  ["screen-design", null],
  ["business-use-case", null],
  ["product-use-case", null],
  ["parts-list", null],
  ["design-dossier-section", null],
  ["wiring-diagram", null],
  ["mechanical-design", null],
  ["order-request", null],
];

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("issue template files", () => {
  it("loads every file in the folder, each key matches its file name, and no requirement key repeats", () => {
    expect(loadIssueTemplates(TEMPLATES_DIR)).toHaveLength(TEMPLATE_FILES.length);
    for (const file of TEMPLATE_FILES) {
      const template = issueTemplateSchema.parse(JSON.parse(readFileSync(path.join(TEMPLATES_DIR, file), "utf8")));
      expect(template.key).toBe(file.replace(/\.json$/, ""));
      const keys = template.requirements.map((requirement) => requirement.key);
      expect(new Set(keys).size).toBe(keys.length);
      expect(template.description.trim().length).toBeGreaterThan(0);
    }
  });

  it.each(CARD_TEMPLATES)("ships %s with version 1 and the exact requirements", (key, title, requirements) => {
    const template = getIssueTemplate(key);
    expect(template.version).toBe(1);
    expect(template.title).toBe(title);
    expect(template.requirements.map((item) => [item.key, item.label, item.minCount, item.required, item.phase]))
      .toEqual(requirements);
  });

  it.each(CARD_APPROVERS)("pins the approver of %s to %s", (key, approver) => {
    expect(getIssueTemplate(key).approver).toBe(approver);
  });
});

describeEmbeddedPostgres("the software template over the API", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-template-files-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(issueEvidenceLinks);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(externalObjects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedIssue() {
    const companyId = randomUUID();
    const issuePrefix = `TF${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Template Files Co",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Software work",
      status: "todo",
      priority: "medium",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      assigneeAgentId: agentId,
    });
    return { companyId, issueId };
  }

  function createApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", source: "local_implicit" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  it("lists all shipped templates to a member of the company", async () => {
    const { companyId } = await seedIssue();
    const res = await request(createApp()).get(`/api/companies/${companyId}/issue-templates`);

    expect(res.status).toBe(200);
    expect(res.body.map((template: IssueTemplate) => template.key)).toEqual(TEMPLATE_KEYS);
    expect(res.body.map((template: IssueTemplate) => template.key)).toContain("software");
  });

  it("holds the start back until the brief is filed, then starts", async () => {
    const { companyId, issueId } = await seedIssue();
    const applied = await request(createApp()).post(`/api/issues/${issueId}/apply-template`).send({ templateKey: "software" });
    expect(applied.status).toBe(200);
    const brief = applied.body.items.find((item: { key: string }) => item.key === "brief");
    expect(brief).toMatchObject({ key: "brief", phase: "before_start", required: true });

    const blocked = await request(createApp()).patch(`/api/issues/${issueId}`).send({ status: "in_progress" });
    expect(blocked.status).toBe(422);
    expect(blocked.body.details).toMatchObject({
      code: "evidence_requirements_missing",
      missing: [{ key: "brief", label: "Tài liệu mô tả: lưu đồ, đặc tả yêu cầu hoặc PUC", have: 0, need: 1 }],
    });

    const externalObjectId = randomUUID();
    await db.insert(externalObjects).values({
      id: externalObjectId,
      companyId,
      providerKey: "test-provider",
      objectType: "test-object",
      externalId: "brief",
    });
    await db.insert(issueEvidenceLinks).values({ companyId, issueId, externalObjectId, requirementId: brief.id });

    const started = await request(createApp()).patch(`/api/issues/${issueId}`).send({ status: "in_progress" });
    expect(started.status).toBe(200);
    const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
    expect(row?.status).toBe("in_progress");
  });
});
