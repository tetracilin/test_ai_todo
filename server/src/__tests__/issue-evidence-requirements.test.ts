import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  assets,
  companies,
  companyMemberships,
  createDb,
  externalObjects,
  heartbeatRuns,
  issueAttachments,
  issueEvidenceLinks,
  issueEvidenceRequirements,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueEvidenceLinkService } from "../services/issue-evidence-links.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { issueService } from "../services/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const REASON = "Supplier sends the certificate next week.";

describeEmbeddedPostgres("issue evidence requirements", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let svc: ReturnType<typeof issueService>;
  let issueCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-evidence-requirements-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 30_000);

  afterEach(async () => {
    await db.delete(issueEvidenceLinks);
    await db.delete(issueAttachments);
    await db.delete(issueRecoveryActions);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(assets);
    await db.delete(externalObjects);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany(overrides: Partial<typeof companies.$inferInsert> = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Evidence List Co",
      issuePrefix: `ER${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      ...overrides,
    });
    return companyId;
  }

  async function seedIssue(companyId: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    issueCounter += 1;
    const id = randomUUID();
    await db.insert(issues).values({
      id,
      companyId,
      title: `Goods receipt ${issueCounter}`,
      status: "todo",
      priority: "medium",
      issueNumber: issueCounter,
      identifier: `ER-${issueCounter}`,
      ...overrides,
    });
    return id;
  }

  async function seedItem(
    companyId: string,
    issueId: string,
    key: string,
    overrides: Partial<typeof issueEvidenceRequirements.$inferInsert> = {},
  ) {
    const id = randomUUID();
    await db.insert(issueEvidenceRequirements).values({ id, companyId, issueId, key, label: `Label ${key}`, ...overrides });
    return id;
  }

  async function seedLink(companyId: string, issueId: string, requirementId: string | null = null) {
    const externalObjectId = randomUUID();
    await db.insert(externalObjects).values({
      id: externalObjectId,
      companyId,
      providerKey: "test-provider",
      objectType: "test-object",
      externalId: externalObjectId,
    });
    const id = randomUUID();
    await db.insert(issueEvidenceLinks).values({ id, companyId, issueId, externalObjectId, requirementId });
    return id;
  }

  async function seedAttachment(companyId: string, issueId: string, requirementId: string | null = null) {
    const assetId = randomUUID();
    await db.insert(assets).values({
      id: assetId,
      companyId,
      provider: "test",
      objectKey: `key-${assetId}`,
      contentType: "image/jpeg",
      byteSize: 10,
      sha256: "a".repeat(64),
    });
    const id = randomUUID();
    await db.insert(issueAttachments).values({ id, companyId, issueId, assetId, requirementId });
    return id;
  }

  async function seedAgent(companyId: string) {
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
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", invocationSource: "assignment" });
    return { agentId, runId };
  }

  /** An issue that an agent is working on, and the app as that agent sees it. */
  async function seedAgentWork(companyId: string) {
    const { agentId, runId } = await seedAgent(companyId);
    const issueId = await seedIssue(companyId, {
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
    });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId } }).where(eq(heartbeatRuns.id, runId));
    return { agentId, issueId, app: createApp({ type: "agent", source: "agent_key", agentId, companyId, runId }) };
  }

  async function seedUser(companyId: string, membershipRole: string, status = "active") {
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status,
      membershipRole,
    });
    return userId;
  }

  function createApp(actor: Record<string, unknown>) {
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

  const boardApp = () => createApp({ type: "board", source: "local_implicit" });

  function userApp(userId: string, companyId: string, membershipRole: string) {
    return createApp({
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole, status: "active" }],
    });
  }

  const statusOf = async (issueId: string) =>
    (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)))[0]?.status;

  const activityOf = (issueId: string, action: string) =>
    db.select().from(activityLog).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, action)));

  const missingError = (...missing: Array<{ key: string; have: number; need: number }>) => ({
    status: 422,
    details: {
      code: "evidence_requirements_missing",
      missing: missing.map((item) => ({ label: `Label ${item.key}`, ...item })),
    },
  });

  describe("close and start check", () => {
    it("leaves an issue without a list to the PC-001 gate alone", async () => {
      const gated = await seedCompany({ evidenceGateEnabled: true });
      const empty = await seedIssue(gated);
      await expect(svc.update(empty, { status: "done" })).rejects.toMatchObject({
        status: 422,
        details: { code: "evidence_gate_missing_evidence" },
      });
      const filed = await seedIssue(gated);
      await seedLink(gated, filed);
      expect((await svc.update(filed, { status: "done" }))?.status).toBe("done");

      const open = await seedCompany();
      expect((await svc.update(await seedIssue(open), { status: "done" }))?.status).toBe("done");
    });

    it("refuses to close while a required item is missing, and names it", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      const photos = await seedItem(companyId, issueId, "photos", { minCount: 2 });
      await seedItem(companyId, issueId, "certificate", { position: 1 });
      await seedItem(companyId, issueId, "supplier_log", { required: false, position: 2 });
      await seedLink(companyId, issueId, photos);
      // Filed on the issue but for no item: it fills nothing.
      await seedLink(companyId, issueId);

      await expect(svc.update(issueId, { status: "done" })).rejects.toMatchObject(
        missingError({ key: "photos", have: 1, need: 2 }, { key: "certificate", have: 0, need: 1 }),
      );
      expect(await statusOf(issueId)).toBe("todo");
      expect((await svc.update(issueId, { status: "cancelled" }))?.status).toBe("cancelled");
    });

    it("counts links and attachments together and then closes", async () => {
      const companyId = await seedCompany({ evidenceGateEnabled: true });
      const issueId = await seedIssue(companyId);
      const photos = await seedItem(companyId, issueId, "photos", { minCount: 2 });
      await seedLink(companyId, issueId, photos);
      await seedAttachment(companyId, issueId, photos);

      expect((await svc.update(issueId, { status: "done" }))?.status).toBe("done");
      // Work on a closed issue is not a second close.
      await db.delete(issueAttachments);
      expect((await svc.update(issueId, { status: "done", priority: "high" }))?.priority).toBe("high");
    });

    it("does not count evidence that is filed on another issue", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      const photos = await seedItem(companyId, issueId, "photos");
      await seedLink(companyId, await seedIssue(companyId), photos);

      await expect(svc.update(issueId, { status: "done" })).rejects.toMatchObject(
        missingError({ key: "photos", have: 0, need: 1 }),
      );
    });

    it("needs the brief before the start, and the whole list before the close", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId, { assigneeUserId: await seedUser(companyId, "operator") });
      const brief = await seedItem(companyId, issueId, "brief", { phase: "before_start" });
      const report = await seedItem(companyId, issueId, "report", { position: 1 });

      await expect(svc.update(issueId, { status: "in_progress" })).rejects.toMatchObject(
        missingError({ key: "brief", have: 0, need: 1 }),
      );
      await expect(svc.update(issueId, { status: "done" })).rejects.toMatchObject(
        missingError({ key: "brief", have: 0, need: 1 }, { key: "report", have: 0, need: 1 }),
      );

      await seedLink(companyId, issueId, brief);
      expect((await svc.update(issueId, { status: "in_progress" }))?.status).toBe("in_progress");
      await seedLink(companyId, issueId, report);
      expect((await svc.update(issueId, { status: "done" }))?.status).toBe("done");
    });
  });

  // The ways to start or close an issue that do not look like "set the status".
  describe("every path", () => {
    it("PATCH by a user", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      await seedItem(companyId, issueId, "photos");

      const res = await request(boardApp()).patch(`/api/issues/${issueId}`).send({ status: "done" });

      expect(res.status).toBe(422);
      expect(res.body.details).toMatchObject(missingError({ key: "photos", have: 0, need: 1 }).details);
      expect(res.body.error).toContain("Label photos (0/1)");
      expect(await statusOf(issueId)).toBe("todo");
    });

    it("PATCH by the assigned agent", async () => {
      const companyId = await seedCompany();
      const { issueId, app } = await seedAgentWork(companyId);
      await seedItem(companyId, issueId, "photos");

      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "done" });

      expect(res.body.details?.code).toBe("evidence_requirements_missing");
      expect(res.status).toBe(422);
      expect(await statusOf(issueId)).toBe("in_progress");
    });

    it("an approving review comment that closes the issue", async () => {
      const companyId = await seedCompany();
      const stageId = randomUUID();
      const { agentId } = await seedAgent(companyId);
      const issueId = await seedIssue(companyId, {
        status: "in_review",
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            { id: stageId, type: "review", approvalsNeeded: 1, participants: [{ type: "user", userId: "board" }] },
          ],
          monitor: null,
          maxReviewRounds: null,
        },
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "user", userId: "board", agentId: null },
          returnAssignee: { type: "agent", agentId, userId: null },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      });
      await seedItem(companyId, issueId, "photos");

      const res = await request(boardApp())
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "## Review: APPROVED\n\nLooks good to me." });

      expect(res.status).toBe(422);
      expect(res.body.details.code).toBe("evidence_requirements_missing");
      expect(await statusOf(issueId)).toBe("in_review");
    });

    it("a recovery action that restores the issue as done", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId, { status: "blocked" });
      await seedItem(companyId, issueId, "photos");
      const { agentId } = await seedAgent(companyId);
      const action = await issueRecoveryActionService(db).upsertSourceScoped({
        companyId,
        sourceIssueId: issueId,
        kind: "missing_disposition",
        ownerType: "agent",
        ownerAgentId: agentId,
        cause: "successful_run_missing_issue_disposition",
        fingerprint: "missing-disposition:evidence-list-test",
        nextAction: "Choose a valid issue disposition.",
      });

      const res = await request(boardApp())
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ actionId: action.id, outcome: "restored", sourceIssueStatus: "done", resolutionNote: "Close it." });

      expect(res.status).toBe(422);
      expect(res.body.details.code).toBe("evidence_requirements_missing");
      expect(await statusOf(issueId)).toBe("blocked");
    });

    it("a checkout, which starts the issue without an update", async () => {
      const companyId = await seedCompany();
      const { agentId, runId } = await seedAgent(companyId);
      const issueId = await seedIssue(companyId);
      const brief = await seedItem(companyId, issueId, "brief", { phase: "before_start" });
      await seedItem(companyId, issueId, "report");

      await expect(svc.checkout(issueId, agentId, ["todo"], runId)).rejects.toMatchObject(
        missingError({ key: "brief", have: 0, need: 1 }),
      );
      // Nothing of the refused checkout stays behind.
      const [refused] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(refused).toMatchObject({ status: "todo", assigneeAgentId: null, checkoutRunId: null, startedAt: null });

      await seedLink(companyId, issueId, brief);
      expect((await svc.checkout(issueId, agentId, ["todo"], runId)).status).toBe("in_progress");
      // Checking out started work again is not a start.
      await db.delete(issueEvidenceLinks);
      expect((await svc.checkout(issueId, agentId, ["in_progress"], runId)).status).toBe("in_progress");
    });

    it("a checkout that takes over the lock of a dead run", async () => {
      const companyId = await seedCompany();
      const { agentId, runId } = await seedAgent(companyId);
      const deadRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: deadRunId, companyId, agentId, status: "failed", invocationSource: "assignment",
      });
      const issueId = await seedIssue(companyId, { assigneeAgentId: agentId, executionRunId: deadRunId });
      await seedItem(companyId, issueId, "brief", { phase: "before_start" });

      await expect(svc.checkout(issueId, agentId, ["todo"], runId)).rejects.toMatchObject(
        missingError({ key: "brief", have: 0, need: 1 }),
      );
      expect(await statusOf(issueId)).toBe("todo");
    });
  });

  describe("evidence removed during the close", () => {
    /** Starts the removal, holds it before its commit, and closes the issue meanwhile. */
    async function closeDuringRemoval(
      issueId: string,
      remove: (beforeCommit: () => Promise<void>) => Promise<unknown>,
    ) {
      let reached!: () => void;
      let release!: () => void;
      const removing = new Promise<void>((resolve) => { reached = resolve; });
      const released = new Promise<void>((resolve) => { release = resolve; });
      const removal = remove(async () => {
        reached();
        await released;
      });
      await removing;

      let settled = false;
      const close = svc.update(issueId, { status: "done" })
        .then((value) => ({ value }), (error) => ({ error }))
        .finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const waited = !settled;
      release();
      await removal;
      return { waited, outcome: await close };
    }

    it("the close waits for an unlink and then sees the item empty", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      const linkId = await seedLink(companyId, issueId, await seedItem(companyId, issueId, "photos"));

      const { waited, outcome } = await closeDuringRemoval(issueId, (beforeCommit) =>
        issueEvidenceLinkService(db).unlink(issueId, linkId, beforeCommit));

      expect(waited).toBe(true);
      expect(outcome).toMatchObject({ error: missingError({ key: "photos", have: 0, need: 1 }) });
      expect(await statusOf(issueId)).toBe("todo");
    });

    it("deleting an attachment waits for a close that has the issue locked", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      const attachmentId = await seedAttachment(companyId, issueId, await seedItem(companyId, issueId, "photos"));

      let deletion!: Promise<unknown>;
      let deleted = false;
      await db.transaction(async (tx) => {
        await svc.update(issueId, { status: "done" }, tx);
        deletion = svc.removeAttachment(attachmentId).then(() => { deleted = true; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(deleted).toBe(false);
      });
      await deletion;
      expect(deleted).toBe(true);
    });
  });

  describe("override", () => {
    async function seedMissing(overrides: Partial<typeof companies.$inferInsert> = {}) {
      const companyId = await seedCompany(overrides);
      const issueId = await seedIssue(companyId);
      await seedItem(companyId, issueId, "certificate");
      return { companyId, issueId };
    }

    it.each(["owner", "admin"])("lets a company %s close with a reason and records it", async (role) => {
      const { companyId, issueId } = await seedMissing();
      const userId = await seedUser(companyId, role);

      const res = await request(userApp(userId, companyId, role))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", evidenceOverrideReason: REASON });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("done");
      const entries = await activityOf(issueId, "issue.evidence_override");
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        actorType: "user",
        actorId: userId,
        details: {
          status: "done",
          reason: REASON,
          missing: [{ key: "certificate", label: "Label certificate", have: 0, need: 1 }],
        },
      });
    });

    it("lets an owner start work without the brief", async () => {
      const companyId = await seedCompany();
      const ownerId = await seedUser(companyId, "owner");
      const issueId = await seedIssue(companyId, { assigneeUserId: ownerId });
      await seedItem(companyId, issueId, "brief", { phase: "before_start" });

      const res = await request(userApp(ownerId, companyId, "owner"))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress", evidenceOverrideReason: REASON });

      expect(res.status).toBe(200);
      const [entry] = await activityOf(issueId, "issue.evidence_override");
      expect(entry?.details).toMatchObject({ status: "in_progress", missing: [{ key: "brief" }] });
    });

    it("refuses an operator, an archived owner and the owner of another company", async () => {
      const { companyId, issueId } = await seedMissing();
      const otherCompanyId = await seedCompany();
      const userIds = [
        await seedUser(companyId, "operator"),
        await seedUser(companyId, "owner", "archived"),
        await seedUser(otherCompanyId, "owner"),
      ];
      for (const actorUserId of userIds) {
        await expect(svc.update(issueId, { status: "done", evidenceOverrideReason: REASON, actorUserId }))
          .rejects.toMatchObject({ status: 403 });
      }
      expect(await statusOf(issueId)).toBe("todo");
      expect(await activityOf(issueId, "issue.evidence_override")).toHaveLength(0);
    });

    it("refuses an agent, also when nothing is missing", async () => {
      const companyId = await seedCompany();
      const { agentId, issueId, app } = await seedAgentWork(companyId);
      const body = { status: "done", evidenceOverrideReason: REASON };
      const expectRefused = async () => {
        const res = await request(app).patch(`/api/issues/${issueId}`).send(body);
        expect(res.status).toBe(403);
        // This refusal, not one of the other reasons to turn an agent away.
        expect(res.body.error).toBe("Only a company owner or admin can override missing evidence");
      };

      await expectRefused();
      await seedItem(companyId, issueId, "certificate");
      await expectRefused();
      // An agent that acts for an owner is still an agent.
      await expect(svc.update(issueId, {
        ...body,
        status: "done",
        actorAgentId: agentId,
        actorUserId: await seedUser(companyId, "owner"),
      })).rejects.toMatchObject({ status: 403 });
      expect(await statusOf(issueId)).toBe("in_progress");
    });

    it("needs a real reason", async () => {
      const { companyId, issueId } = await seedMissing();
      const app = userApp(await seedUser(companyId, "owner"), companyId, "owner");
      for (const evidenceOverrideReason of ["too short", "          x          ", "x".repeat(1001)]) {
        const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "done", evidenceOverrideReason });
        expect(res.status).toBe(400);
      }
    });

    it("writes no override entry when nothing was missing", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      const actorUserId = await seedUser(companyId, "owner");

      await svc.update(issueId, { status: "done", evidenceOverrideReason: REASON, actorUserId });

      expect(await activityOf(issueId, "issue.evidence_override")).toHaveLength(0);
    });

    it("does not open the PC-001 gate", async () => {
      const { companyId, issueId } = await seedMissing({ evidenceGateEnabled: true });
      const actorUserId = await seedUser(companyId, "owner");

      await expect(svc.update(issueId, { status: "done", evidenceOverrideReason: REASON, actorUserId }))
        .rejects.toMatchObject({ details: { code: "evidence_gate_missing_evidence" } });
      expect(await activityOf(issueId, "issue.evidence_override")).toHaveLength(0);

      await seedLink(companyId, issueId);
      expect((await svc.update(issueId, { status: "done", evidenceOverrideReason: REASON, actorUserId }))?.status)
        .toBe("done");
    });
  });

  describe("routes", () => {
    it("lists the items in order with what is filed for each", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      expect((await request(boardApp()).get(`/api/issues/${issueId}/evidence-requirements`)).body)
        .toEqual({ items: [], complete: true });

      const log = await seedItem(companyId, issueId, "supplier_log", { position: 1, required: false });
      const photos = await seedItem(companyId, issueId, "photos", { position: 0, minCount: 2 });
      await seedLink(companyId, issueId, photos);
      const base = { minCount: 1, required: true, phase: "before_done" };

      const first = await request(boardApp()).get(`/api/issues/${issueId}/evidence-requirements`);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({
        items: [
          { ...base, id: photos, key: "photos", label: "Label photos", minCount: 2, filledCount: 1, missing: true },
          { ...base, id: log, key: "supplier_log", label: "Label supplier_log", required: false, filledCount: 0, missing: false },
        ],
        complete: false,
      });

      await seedAttachment(companyId, issueId, photos);
      const second = await request(boardApp()).get(`/api/issues/${issueId}/evidence-requirements`);
      expect(second.body).toMatchObject({ items: [{ filledCount: 2, missing: false }, {}], complete: true });
    });

    it.each(["link", "attachment"] as const)("assigns and clears the item of a %s, with an entry each time", async (type) => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      const photos = await seedItem(companyId, issueId, "photos");
      const evidenceId = await (type === "link" ? seedLink : seedAttachment)(companyId, issueId);
      const path = `/api/issues/${issueId}/evidence-${type}s/${evidenceId}`;
      const app = boardApp();
      const filled = async () =>
        (await request(app).get(`/api/issues/${issueId}/evidence-requirements`)).body.items[0].filledCount;

      const assigned = await request(app).patch(path).send({ requirementId: photos });
      expect(assigned.status).toBe(200);
      expect(assigned.body).toEqual({ id: evidenceId, issueId, requirementId: photos });
      expect(await filled()).toBe(1);
      // Sending it again changes nothing and writes nothing.
      await request(app).patch(path).send({ requirementId: photos });
      expect((await request(app).patch(path).send({ requirementId: null })).status).toBe(200);
      expect(await filled()).toBe(0);

      const entries = await activityOf(issueId, "issue.evidence_requirement_assigned");
      expect(entries.map((entry) => entry.details)).toEqual(expect.arrayContaining([
        expect.objectContaining({ evidenceType: type, evidenceId, requirementId: photos, previousRequirementId: null }),
        expect.objectContaining({ evidenceType: type, evidenceId, requirementId: null, previousRequirementId: photos }),
      ]));
      expect(entries).toHaveLength(2);
    });

    it("refuses an item or evidence of another issue, a bad body and another company", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      const otherIssueId = await seedIssue(companyId);
      const photos = await seedItem(companyId, issueId, "photos");
      const otherItem = await seedItem(companyId, otherIssueId, "photos");
      const linkId = await seedLink(companyId, issueId);
      const otherLinkId = await seedLink(companyId, otherIssueId);
      const app = boardApp();
      const patch = (target: string, body: object, as = app) =>
        request(as).patch(`/api/issues/${issueId}/evidence-links/${target}`).send(body);

      expect((await patch(linkId, { requirementId: otherItem })).status).toBe(422);
      expect((await patch(otherLinkId, { requirementId: photos })).status).toBe(404);
      expect((await patch("not-an-id", { requirementId: photos })).status).toBe(404);
      expect((await patch(linkId, {})).status).toBe(400);

      const strangerCompanyId = await seedCompany();
      const stranger = userApp(await seedUser(strangerCompanyId, "owner"), strangerCompanyId, "owner");
      expect((await patch(linkId, { requirementId: photos }, stranger)).status).toBe(404);
      expect((await request(stranger).get(`/api/issues/${issueId}/evidence-requirements`)).status).toBe(404);
      const [row] = await db.select().from(issueEvidenceLinks).where(eq(issueEvidenceLinks.id, linkId));
      expect(row?.requirementId).toBeNull();
    });

    it("clears the item when a link moves to another issue", async () => {
      const companyId = await seedCompany();
      const issueId = await seedIssue(companyId);
      const linkId = await seedLink(companyId, issueId, await seedItem(companyId, issueId, "photos"));
      const targetIssueId = await seedIssue(companyId);

      const res = await request(boardApp())
        .post(`/api/issues/${issueId}/evidence-links/${linkId}/move`)
        .send({ toIssueId: targetIssueId });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ issueId: targetIssueId, requirementId: null });
    });
  });
});
