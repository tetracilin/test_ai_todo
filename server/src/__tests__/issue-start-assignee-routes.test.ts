import type { Server } from "node:http";
import express from "express";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { unprocessable } from "../errors.js";
import { issueRoutes } from "../routes/issues.js";
import { resolveImplicitInProgressAssignee, resolveLockedImplicitInProgressAssignee } from "../services/issue-start-assignee.js";

const USER_ID = "user-1";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(async () => null),
  update: vi.fn(),
  getRelationSummaries: vi.fn(async () => ({ blockedBy: [], blocks: [] })),
  getCurrentScheduledRetry: vi.fn(async () => null),
  getDependencyReadiness: vi.fn(async () => ({ unresolvedBlockerCount: 0 })),
}));

const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(async () => ({ allowed: true, action: "tasks:assign" })),
  canUser: vi.fn(async () => true),
  hasPermission: vi.fn(async () => true),
}));

const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  agentService: () => ({ getById: vi.fn(async () => null) }),
  companyService: () => ({ getById: vi.fn(async () => ({ id: "company-1", attachmentMaxBytes: 10 * 1024 * 1024 })) }),
  companySkillService: () => ({ completeTestRunForIssue: vi.fn(async () => null) }),
  documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
  documentService: () => ({}),
  executionWorkspaceService: () => ({}),
  projectService: () => ({}),
  environmentService: () => ({}),
  instanceSettingsService: () => ({
    get: vi.fn(async () => ({
      id: "instance-settings-1",
      general: { censorUsernameInLogs: false, feedbackDataSharingPreference: "prompt" },
    })),
    listCompanyIds: vi.fn(async () => ["company-1"]),
  }),
  feedbackService: () => ({
    listIssueVotesForUser: vi.fn(async () => []),
    saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
  }),
  goalService: () => ({ getById: vi.fn(), getDefaultCompanyGoal: vi.fn() }),
  heartbeatService: () => ({
    wakeup: vi.fn(async () => undefined),
    getRun: vi.fn(async () => null),
    getActiveRunForAgent: vi.fn(async () => null),
    cancelRun: vi.fn(async () => null),
  }),
  issueApprovalService: () => ({ listApprovalsForIssue: vi.fn(async () => []) }),
  issueRecoveryActionService: () => ({
    getActiveForIssue: vi.fn(async () => null),
    listActiveForIssues: vi.fn(async () => new Map()),
  }),
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({ addedReferencedIssues: [], removedReferencedIssues: [], currentReferencedIssues: [] }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: async () => undefined,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueService: () => mockIssueService,
  issueThreadInteractionService: () => ({
    expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
    expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
    expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  }),
  logActivity: mockLogActivity,
  routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
  workProductService: () => ({}),
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => ({}),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({ normalizeEnvBindingsForPersistence: vi.fn(async (_c: string, env: unknown) => env) }),
}));

vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: vi.fn(),
}));

vi.mock("../services/task-watchdog-scope.js", () => ({
  TASK_WATCHDOG_ORIGIN_KIND: "task_watchdog",
  resolveTaskWatchdogMutationScope: vi.fn(async () => ({ kind: "none" })),
  issueIsInTaskWatchdogSubtree: vi.fn(async () => false),
  taskWatchdogScopeAllowsIssueMutation: vi.fn(async () => ({ kind: "allowed" })),
}));

vi.mock("../services/cross-issue-influence-limit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/cross-issue-influence-limit.js")>();
  return { ...actual, observeCrossIssueInfluence: vi.fn(async () => ({ allowed: true })) };
});

let currentActor: Record<string, unknown> = {
  type: "board",
  userId: USER_ID,
  source: "session",
  companyIds: ["company-1"],
};

let issueServer: Server | null = null;

function createIssueApp() {
  issueServer ??= (() => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = currentActor;
      next();
    });
    app.use("/api", issueRoutes({} as any, {} as any));
    app.use(errorHandler);
    return app.listen(0);
  })();
  return issueServer;
}

function issueFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "issue-1",
    companyId: "company-1",
    identifier: "PAPA-1",
    title: "Task",
    description: null,
    status: "todo",
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: null,
    createdByUserId: null,
    projectId: null,
    parentId: null,
    executionPolicy: null,
    executionState: null,
    reviewPolicy: null,
    checkoutRunId: null,
    executionRunId: null,
    ...overrides,
  };
}

function mockUpdateFromExisting(
  existing: ReturnType<typeof issueFixture>,
  lockedRow: ReturnType<typeof issueFixture> = existing,
) {
  mockIssueService.update.mockImplementation(async (_id: string, data: Record<string, unknown>) => {
    const appliesImplicitAssignee =
      typeof data.implicitAssigneeUserId === "string" &&
      !lockedRow.assigneeAgentId &&
      !lockedRow.assigneeUserId &&
      data.assigneeAgentId === undefined &&
      data.assigneeUserId === undefined;
    const next = {
      ...existing,
      assigneeAgentId: lockedRow.assigneeAgentId,
      assigneeUserId: lockedRow.assigneeUserId,
      ...(data.status !== undefined ? { status: data.status } : {}),
      ...(data.assigneeUserId !== undefined ? { assigneeUserId: data.assigneeUserId } : {}),
      ...(appliesImplicitAssignee ? { assigneeUserId: data.implicitAssigneeUserId } : {}),
      ...(data.assigneeAgentId !== undefined ? { assigneeAgentId: data.assigneeAgentId } : {}),
    };
    return {
      ...next,
      changes: {
        ...(next.status !== existing.status ? { status: { from: existing.status, to: next.status } } : {}),
        ...(next.assigneeUserId !== lockedRow.assigneeUserId
          ? { assigneeUserId: { from: lockedRow.assigneeUserId, to: next.assigneeUserId } }
          : {}),
      },
    };
  });
}

describe.sequential("PATCH /api/issues/:id starting an unassigned issue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentActor = { type: "board", userId: USER_ID, source: "session", companyIds: ["company-1"] };
    mockAccessService.decide.mockResolvedValue({ allowed: true, action: "tasks:assign" });
  });

  afterAll(async () => {
    if (!issueServer) return;
    await new Promise<void>((resolve, reject) => {
      issueServer!.close((err) => (err ? reject(err) : resolve()));
    });
    issueServer = null;
  });

  it("assigns the signed-in person and saves in_progress in one step", async () => {
    const existing = issueFixture();
    mockIssueService.getById.mockResolvedValue(existing);
    mockUpdateFromExisting(existing);

    const res = await request(createIssueApp())
      .patch("/api/issues/issue-1")
      .send({ status: "in_progress" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "issue-1",
      expect.objectContaining({ status: "in_progress", implicitAssigneeUserId: USER_ID }),
    );
    const data = mockIssueService.update.mock.calls.at(-1)?.[1];
    expect(data.assigneeUserId).toBeUndefined();
  });

  it("logs both the status change and the assignment", async () => {
    const existing = issueFixture();
    mockIssueService.getById.mockResolvedValue(existing);
    mockUpdateFromExisting(existing);

    const res = await request(createIssueApp())
      .patch("/api/issues/issue-1")
      .send({ status: "in_progress" });

    expect(res.status).toBe(200);
    const updatedLog = mockLogActivity.mock.calls.find((call) => call[1]?.action === "issue.updated");
    expect(updatedLog?.[1]?.details).toMatchObject({
      status: "in_progress",
      assigneeUserId: USER_ID,
      changes: {
        status: { from: "todo", to: "in_progress" },
        assigneeUserId: { from: null, to: USER_ID },
      },
    });
  });

  it("keeps an existing agent or user assignee", async () => {
    for (const existing of [
      issueFixture({ assigneeAgentId: "agent-1" }),
      issueFixture({ assigneeUserId: "user-2" }),
    ]) {
      mockIssueService.getById.mockResolvedValue(existing);
      mockUpdateFromExisting(existing);

      const res = await request(createIssueApp())
        .patch("/api/issues/issue-1")
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      const data = mockIssueService.update.mock.calls.at(-1)?.[1];
      expect(data.assigneeAgentId).toBeUndefined();
      expect(data.assigneeUserId).toBeUndefined();
    }
  });

  it("keeps a concurrent assignee made before the write lock", async () => {
    const existing = issueFixture();
    const lockedByAnotherPerson = issueFixture({ assigneeUserId: "user-2" });
    mockIssueService.getById.mockResolvedValue(existing);
    mockUpdateFromExisting(existing, lockedByAnotherPerson);

    const res = await request(createIssueApp())
      .patch("/api/issues/issue-1")
      .send({ status: "in_progress" });

    expect(res.status).toBe(200);
    expect(res.body.assigneeUserId).toBe("user-2");
    const updatedLog = mockLogActivity.mock.calls.find((call) => call[1]?.action === "issue.updated");
    expect(updatedLog?.[1]?.details).not.toMatchObject({ assigneeUserId: USER_ID });
  });

  it("does not auto-assign when the request removes the assignee, so the service still refuses", async () => {
    const existing = issueFixture();
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockRejectedValue(unprocessable("in_progress issues require an assignee"));

    for (const [body, expectedAssigneeUserId] of [
      [{ status: "in_progress", assigneeUserId: null }, null],
      [{ status: "in_progress", assigneeAgentId: null }, undefined],
    ] as const) {
      const res = await request(createIssueApp())
        .patch("/api/issues/issue-1")
        .send(body);

      expect(res.status).toBe(422);
      expect(res.body.error).toBe("in_progress issues require an assignee");
      const data = mockIssueService.update.mock.calls.at(-1)?.[1];
      expect(data.assigneeUserId).toBe(expectedAssigneeUserId);
    }
  });

  it("gives agents and personless API keys the same answer as today", async () => {
    currentActor = { type: "agent", agentId: "agent-2", companyId: "company-1", source: "agent_key", runId: "run-1" };
    const existing = issueFixture();
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockRejectedValue(unprocessable("in_progress issues require an assignee"));

    const res = await request(createIssueApp())
      .patch("/api/issues/issue-1")
      .send({ status: "in_progress" });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("in_progress issues require an assignee");
    const data = mockIssueService.update.mock.calls.at(-1)?.[1];
    expect(data.assigneeUserId).toBeUndefined();
  });
});

describe("resolveImplicitInProgressAssignee", () => {
  const base = {
    actorType: "user",
    actorUserId: USER_ID,
    status: "in_progress",
    assigneeAgentId: undefined,
    assigneeUserId: undefined,
    existingAssigneeAgentId: null,
    existingAssigneeUserId: null,
  };

  it("returns the actor for an unassigned issue started by a person", () => {
    expect(resolveImplicitInProgressAssignee(base)).toBe(USER_ID);
  });

  it("returns null when the issue already has an assignee or the request sets one", () => {
    expect(resolveImplicitInProgressAssignee({ ...base, existingAssigneeAgentId: "agent-1" })).toBeNull();
    expect(resolveImplicitInProgressAssignee({ ...base, existingAssigneeUserId: "user-2" })).toBeNull();
    expect(resolveImplicitInProgressAssignee({ ...base, assigneeAgentId: "agent-1" })).toBeNull();
    expect(resolveImplicitInProgressAssignee({ ...base, assigneeUserId: "user-2" })).toBeNull();
  });

  it("returns null when the request explicitly removes the assignee", () => {
    expect(resolveImplicitInProgressAssignee({ ...base, assigneeUserId: null })).toBeNull();
    expect(resolveImplicitInProgressAssignee({ ...base, assigneeAgentId: null })).toBeNull();
  });

  it("returns null for agents, personless actors, and other statuses", () => {
    expect(resolveImplicitInProgressAssignee({ ...base, actorType: "agent", actorUserId: null })).toBeNull();
    expect(resolveImplicitInProgressAssignee({ ...base, actorUserId: null })).toBeNull();
    expect(resolveImplicitInProgressAssignee({ ...base, status: "todo" })).toBeNull();
  });
});

describe("resolveLockedImplicitInProgressAssignee", () => {
  const base = {
    implicitAssigneeUserId: USER_ID,
    lockedAssigneeAgentId: null,
    lockedAssigneeUserId: null,
    requestAssigneeAgentId: undefined,
    requestAssigneeUserId: undefined,
  };

  it("applies the implicit assignee when the locked row is still unassigned", () => {
    expect(resolveLockedImplicitInProgressAssignee(base)).toBe(USER_ID);
  });

  it("keeps a concurrent assignee on the locked row", () => {
    expect(
      resolveLockedImplicitInProgressAssignee({ ...base, lockedAssigneeAgentId: "agent-1" }),
    ).toBeNull();
    expect(
      resolveLockedImplicitInProgressAssignee({ ...base, lockedAssigneeUserId: "user-2" }),
    ).toBeNull();
  });

  it("does not apply when the request carried its own assignee field or no implicit id", () => {
    expect(
      resolveLockedImplicitInProgressAssignee({ ...base, requestAssigneeUserId: null }),
    ).toBeNull();
    expect(
      resolveLockedImplicitInProgressAssignee({ ...base, requestAssigneeAgentId: "agent-1" }),
    ).toBeNull();
    expect(resolveLockedImplicitInProgressAssignee({ ...base, implicitAssigneeUserId: null })).toBeNull();
  });
});
