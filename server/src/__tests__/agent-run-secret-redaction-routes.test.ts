import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { REDACTED_EVENT_VALUE } from "../redaction.js";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  buildRunOutputSilence: vi.fn(),
  decorateActiveRunStatus: vi.fn(),
  getRetryExhaustedReason: vi.fn(),
  getRun: vi.fn(),
  getRunLogAccess: vi.fn(),
  listEvents: vi.fn(),
  readLog: vi.fn(),
  wakeup: vi.fn(),
}));

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(),
  getExperimental: vi.fn(),
  getGeneral: vi.fn(),
  listCompanyIds: vi.fn(),
}));

// Opaque material that never contains the secret; resolveVersion maps it back.
const fakeSecretProvider = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    values,
    provider: {
      createSecret: vi.fn(async ({ value }: { value: string }) => {
        const ref = `opaque-material-${values.size + 1}`;
        values.set(ref, value);
        return {
          material: { provider: "local_encrypted", ciphertext: ref },
          valueSha256: `sha256-${ref}`,
          externalRef: null,
        };
      }),
      resolveVersion: vi.fn(async ({ material }: { material: Record<string, unknown> }) =>
        values.get(String(material.ciphertext)) ?? ""),
    },
  };
});

const companyId = "company-1";
const runId = "run-1";
const secret = "invented-pc012-secret-9462";

function registerModuleMocks() {
  vi.doMock("../routes/authz.js", async () => vi.importActual("../routes/authz.js"));

  vi.doMock("../services/agents.js", () => ({
    agentService: () => mockAgentService,
  }));

  vi.doMock("../services/heartbeat.js", () => ({
    heartbeatService: () => mockHeartbeatService,
  }));

  vi.doMock("../services/instance-settings.js", () => ({
    instanceSettingsService: () => mockInstanceSettingsService,
  }));

  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
  }));

  vi.doMock("../secrets/provider-registry.js", () => ({
    getSecretProvider: () => fakeSecretProvider.provider,
  }));

  vi.doMock("../services/index.js", () => ({
    agentService: () => mockAgentService,
    agentInstructionsService: () => ({}),
    accessService: () => ({
      canUser: vi.fn(async () => true),
      decide: vi.fn(async (input: { action?: string }) => ({
        allowed: true,
        action: input.action,
        reason: "allow_explicit_grant",
        explanation: "Allowed by test grant.",
      })),
      hasPermission: vi.fn(async () => true),
    }),
    approvalService: () => ({}),
    builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
    companySkillService: () => ({ listRuntimeSkillEntries: vi.fn() }),
    budgetService: () => ({}),
    heartbeatService: () => mockHeartbeatService,
    issueApprovalService: () => ({}),
    issueService: () => mockIssueService,
    logActivity: vi.fn(),
    secretService: () => ({}),
    syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
    workspaceOperationService: () => ({}),
  }));

  vi.doMock("../adapters/index.js", () => ({
    findServerAdapter: vi.fn(),
    listAdapterModels: vi.fn(),
    detectAdapterModel: vi.fn(),
    findActiveServerAdapter: vi.fn(),
    requireServerAdapter: vi.fn(),
  }));
}

type InMemoryRunRow = {
  id: string;
  companyId: string;
  status: string;
  contextSnapshot: Record<string, unknown>;
};

function createRunRedactionDb(row: InMemoryRunRow) {
  function selectChain() {
    const rows = () => [{ contextSnapshot: row.contextSnapshot }];
    const chain = {
      from: () => chain,
      where: () => chain,
      for: () => Promise.resolve(rows()),
      then: (
        resolve: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows()).then(resolve, reject),
    };
    return chain;
  }

  function updateChain() {
    const chain = {
      set: (values: { contextSnapshot?: Record<string, unknown> }) => {
        if (values.contextSnapshot) row.contextSnapshot = values.contextSnapshot;
        return chain;
      },
      where: () => Promise.resolve(),
    };
    return chain;
  }

  const db = {
    select: vi.fn(() => selectChain()),
    update: vi.fn(() => updateChain()),
    transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn(db)),
  };
  return db;
}

async function createApp(db: unknown) {
  const [{ agentRoutes }, { errorHandler }] = await Promise.all([
    vi.importActual<typeof import("../routes/agents.js")>("../routes/agents.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "local-board",
      companyIds: [companyId],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", agentRoutes(db as any));
  app.use(errorHandler);
  return app;
}

async function registerSecretForRun(row: InMemoryRunRow) {
  const { createRunSecretRedactionRegistry } = await vi.importActual<
    typeof import("../services/run-secret-redaction.js")
  >("../services/run-secret-redaction.js");
  const db = createRunRedactionDb(row);
  await createRunSecretRedactionRegistry(db as any).register(companyId, runId, secret);
  return db;
}

describe("run API secret redaction", () => {
  // Warm the transform cache for the very large agents router.
  beforeAll(async () => {
    await vi.importActual("../routes/agents.js");
    await vi.importActual("../middleware/index.js");
  }, 120_000);

  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../services/agents.js");
    vi.doUnmock("../services/heartbeat.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../services/instance-settings.js");
    vi.doUnmock("../services/issues.js");
    vi.doUnmock("../secrets/provider-registry.js");
    vi.doUnmock("../adapters/index.js");
    vi.doUnmock("../routes/agents.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    fakeSecretProvider.values.clear();
    mockInstanceSettingsService.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
    });
    mockHeartbeatService.decorateActiveRunStatus.mockImplementation((run) => ({
      ...run,
      currentStatusMessage: null,
      currentStatusUpdatedAt: null,
    }));
    mockHeartbeatService.buildRunOutputSilence.mockResolvedValue(null);
    mockHeartbeatService.getRetryExhaustedReason.mockResolvedValue(null);
    mockHeartbeatService.getRun.mockResolvedValue({
      id: runId,
      companyId,
      status: "running",
    });
    mockHeartbeatService.getRunLogAccess.mockResolvedValue({
      id: runId,
      companyId,
      logStore: "local_file",
      logRef: "logs/run-1.ndjson",
    });
  });

  it("returns run events without a registered secret in the adapter.invoke prompt", async () => {
    const row: InMemoryRunRow = { id: runId, companyId, status: "running", contextSnapshot: {} };
    const db = await registerSecretForRun(row);
    // The stored registry material is opaque and does not contain the secret.
    expect(JSON.stringify(row.contextSnapshot)).not.toContain(secret);
    expect(row.contextSnapshot).toHaveProperty("paperclipSecretRedactions");

    mockHeartbeatService.listEvents.mockResolvedValue([
      {
        id: "event-1",
        runId,
        companyId,
        seq: 1,
        eventType: "adapter.invoke",
        stream: "system",
        level: "info",
        message: "adapter invocation",
        payload: {
          adapterType: "claude_local",
          command: "claude",
          prompt: `Deploy the release using ${secret} before the freeze.`,
        },
        createdAt: new Date("2026-12-30T02:00:00.000Z"),
      },
    ]);

    const res = await request(await createApp(db))
      .get(`/api/heartbeat-runs/${runId}/events`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.text).not.toContain(secret);
    expect(res.text).not.toContain("paperclipSecretRedactions");
    expect(res.text).not.toContain("opaque-material-1");
    expect(res.body).toHaveLength(1);
    expect(res.body[0].payload.prompt).toBe(
      `Deploy the release using ${REDACTED_EVENT_VALUE} before the freeze.`,
    );
    expect(res.body[0].message).toBe("adapter invocation");
  });

  it("returns run log content without a registered secret in a tool input and tool result", async () => {
    const row: InMemoryRunRow = { id: runId, companyId, status: "running", contextSnapshot: {} };
    const db = await registerSecretForRun(row);
    const content = [
      JSON.stringify({
        type: "tool_call",
        tool: "bash",
        input: { command: `curl -H "Authorization: Bearer ${secret}" https://example.test/status` },
      }),
      JSON.stringify({
        type: "tool_result",
        output: `connection ok for ${secret}; done`,
      }),
    ].join("\n");

    mockHeartbeatService.readLog.mockResolvedValue({
      runId,
      content,
      nextOffset: content.length,
    });

    const res = await request(await createApp(db))
      .get(`/api/heartbeat-runs/${runId}/log`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.text).not.toContain(secret);
    expect(res.text).not.toContain("paperclipSecretRedactions");
    expect(res.text).not.toContain("opaque-material-1");
    expect(res.body.content).toContain(REDACTED_EVENT_VALUE);
    expect(res.body.content).toContain("https://example.test/status");
    expect(res.body.content).toContain("connection ok for");
    expect(res.body.content).toContain("; done");
    expect(mockHeartbeatService.readLog).toHaveBeenCalledWith(
      expect.objectContaining({ id: runId, companyId }),
      expect.objectContaining({ offset: 0 }),
    );
  });

  it("returns run detail without registry material and redacts stored occurrences", async () => {
    const row: InMemoryRunRow = {
      id: runId,
      companyId,
      status: "running",
      contextSnapshot: { issueId: "issue-1", note: `keeps ${secret} nearby` },
    };
    const db = await registerSecretForRun(row);
    mockHeartbeatService.getRun.mockResolvedValue(row);

    const res = await request(await createApp(db))
      .get(`/api/heartbeat-runs/${runId}`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.text).not.toContain(secret);
    expect(res.text).not.toContain("paperclipSecretRedactions");
    expect(res.text).not.toContain("opaque-material-1");
    expect(res.body.contextSnapshot).not.toHaveProperty("paperclipSecretRedactions");
    expect(res.body.contextSnapshot.note).toBe(`keeps ${REDACTED_EVENT_VALUE} nearby`);
  });
});
