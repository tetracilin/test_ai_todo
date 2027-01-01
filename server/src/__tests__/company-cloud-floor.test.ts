import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockCompanyService = vi.hoisted(() => ({
  create: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  ensureMembership: vi.fn(),
  ensureRoleDefaultGrants: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  agentService: () => ({}),
  budgetService: () => mockBudgetService,
  companyArtifactsService: () => ({}),
  companyPortabilityService: () => ({}),
  companyService: () => mockCompanyService,
  feedbackService: () => ({}),
  logActivity: mockLogActivity,
  workTimelineService: () => ({}),
}));

const createdCompany = {
  id: "company-new",
  name: "New Company",
  budgetMonthlyCents: 0,
};

async function createApp(actor: Record<string, unknown>) {
  const [{ companyRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/companies.js"),
    import("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api/companies", companyRoutes({} as any));
  app.use(errorHandler);
  return app;
}

describe("POST /api/companies Cloud floor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    delete process.env.PAPERCLIP_MANAGED_CONFIG;
    mockCompanyService.create.mockResolvedValue(createdCompany);
  });

  afterEach(() => {
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    delete process.env.PAPERCLIP_MANAGED_CONFIG;
  });

  it("returns 403 cloud_managed before creating a second company on Cloud", async () => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "tenant-secret";
    const app = await createApp({
      type: "board",
      source: "cloud_tenant",
      userId: "cloud-user",
      isInstanceAdmin: true,
    });

    const res = await request(app).post("/api/companies").send({ name: "Second Company" });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "cloud_managed" });
    expect(mockCompanyService.create).not.toHaveBeenCalled();
    expect(mockAccessService.ensureMembership).not.toHaveBeenCalled();
  });

  it("applies the Cloud floor before request-body validation", async () => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "tenant-secret";
    const app = await createApp({
      type: "board",
      source: "cloud_tenant",
      userId: "cloud-user",
      isInstanceAdmin: true,
    });

    const res = await request(app).post("/api/companies").send({ name: "" });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "cloud_managed" });
    expect(mockCompanyService.create).not.toHaveBeenCalled();
  });

  it("preserves self-hosted company creation", async () => {
    const app = await createApp({
      type: "board",
      source: "local_implicit",
      userId: "local-user",
      isInstanceAdmin: true,
    });

    const res = await request(app).post("/api/companies").send({ name: "New Company" });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(createdCompany);
    expect(mockCompanyService.create).toHaveBeenCalledWith(expect.objectContaining({
      name: "New Company",
      defaultResponsibleUserId: "local-user",
    }));
    expect(mockAccessService.ensureMembership).toHaveBeenCalledWith(
      "company-new",
      "user",
      "local-user",
      "owner",
      "active",
    );
  });

  describe("PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION", () => {
    const member = { type: "board", source: "session", userId: "member-1", isInstanceAdmin: false };
    const create = async (actor: Record<string, unknown>) =>
      request(await createApp(actor)).post("/api/companies").send({ name: "New Company" });

    afterEach(() => {
      delete process.env.PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION;
    });

    it.each([undefined, "", "false", "1"])("refuses a member when it is %j", async (value) => {
      if (value !== undefined) process.env.PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION = value;
      expect((await create(member)).status).toBe(403);
      expect(mockCompanyService.create).not.toHaveBeenCalled();
    });

    it("lets a signed-in member create a company and makes that member its owner", async () => {
      process.env.PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION = "true";
      expect((await create(member)).status).toBe(201);
      expect(mockAccessService.ensureMembership).toHaveBeenCalledWith("company-new", "user", "member-1", "owner", "active");
    });

    it("still refuses API keys and agents", async () => {
      process.env.PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION = "true";
      expect((await create({ ...member, source: "board_key" })).status).toBe(403);
      expect((await create({ type: "agent", source: "agent_key", agentId: "agent-1" })).status).toBe(403);
      expect(mockCompanyService.create).not.toHaveBeenCalled();
    });
  });
});
