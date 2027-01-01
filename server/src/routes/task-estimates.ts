import { Router, type Request, type RequestHandler } from "express";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueEffortActuals, issueEstimates, issues } from "@paperclipai/db";
import { manualEstimateRangeSchema, upsertEffortActualSchema } from "@paperclipai/shared";
import { forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService, instanceSettingsService, logActivity, publishActivity } from "../services/index.js";
import type { ActivityPublication } from "../services/activity-log.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { estimateQuality, historyEstimateProvider } from "../services/task-estimator.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

type EstimateRow = typeof issueEstimates.$inferSelect;

/** A manual estimate always wins; otherwise the newest active estimate counts. */
export function selectEffectiveEstimate(estimates: EstimateRow[]): EstimateRow | null {
  return (
    estimates.find((estimate) => estimate.source === "manual") ??
    estimates.find((estimate) => estimate.status === "active") ??
    null
  );
}

export function taskEstimateRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);
  const settings = instanceSettingsService(db);

  const requireEstimatesEnabled: RequestHandler = async (_req, _res, next) => {
    const experimental = await settings.getExperimental();
    if (experimental.enableTaskEstimates !== true) return next(notFound("Task estimates are not enabled"));
    next();
  };

  type IssueScope = {
    id: string;
    companyId: string;
    projectId: string | null;
    parentId: string | null;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    status: string;
  };

  async function loadIssueInCompany(companyId: string, issueId: string): Promise<IssueScope> {
    const [issue] = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        status: issues.status,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
    if (!issue) throw notFound("Issue not found");
    return issue;
  }

  function scopeForIssue(issue: IssueScope) {
    return {
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
    };
  }

  function resourceForIssue(issue: IssueScope) {
    return {
      type: "issue" as const,
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      status: issue.status,
    };
  }

  async function assertCanWrite(req: Request, companyId: string, issueId: string) {
    assertCompanyAccess(req, companyId);
    const issue = await loadIssueInCompany(companyId, issueId);
    // Writes are authorized as an issue mutation, like the normal Issue routes: the
    // existing assignee is not a new assignment target, so a terminated assignee
    // does not block saving an estimate or the actual effort.
    const decision = await access.decide({
      actor: req.actor,
      action: "issue:mutate",
      resource: resourceForIssue(issue),
      scope: scopeForIssue(issue),
    });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  async function assertCanRead(req: Request, companyId: string, issueId: string) {
    assertCompanyAccess(req, companyId);
    const issue = await loadIssueInCompany(companyId, issueId);
    const decision = await access.decide({
      actor: req.actor,
      action: "issue:read",
      resource: resourceForIssue(issue),
      scope: scopeForIssue(issue),
    });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  function authorColumns(req: Request) {
    const actor = getActorInfo(req);
    return {
      authorAgentId: actor.actorType === "agent" ? actor.agentId : null,
      authorUserId: actor.actorType === "user" ? actor.actorId : null,
    };
  }

  async function logWrite(
    txDb: Db,
    req: Request,
    companyId: string,
    action: string,
    details: Record<string, unknown>,
    publications: ActivityPublication[],
  ) {
    const actor = getActorInfo(req);
    await logActivity(
      txDb,
      {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action,
        entityType: "issue",
        entityId: req.params.issueId as string,
        details,
      },
      publications,
    );
  }

  router.get("/companies/:companyId/issues/:issueId/estimates", requireEstimatesEnabled, async (req, res) => {
    const companyId = req.params.companyId as string;
    const issueId = req.params.issueId as string;
    await assertCanRead(req, companyId, issueId);
    const estimates = await db
      .select()
      .from(issueEstimates)
      .where(and(eq(issueEstimates.companyId, companyId), eq(issueEstimates.issueId, issueId)))
      .orderBy(desc(issueEstimates.createdAt), desc(issueEstimates.id));
    const [actual] = await db
      .select()
      .from(issueEffortActuals)
      .where(and(eq(issueEffortActuals.companyId, companyId), eq(issueEffortActuals.issueId, issueId)));
    res.json({ estimates, effective: selectEffectiveEstimate(estimates), actual: actual ?? null });
  });

  router.post(
    "/companies/:companyId/issues/:issueId/estimates",
    requireEstimatesEnabled,
    validate(manualEstimateRangeSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const issueId = req.params.issueId as string;
      await assertCanWrite(req, companyId, issueId);
      const publications: ActivityPublication[] = [];
      // Append-only: a new estimate is a new row, never an update of an older one.
      const estimate = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const [created] = await txDb
          .insert(issueEstimates)
          .values({
            companyId,
            issueId,
            source: "manual",
            status: "active",
            humanLowMinutes: req.body.humanLowMinutes,
            humanLikelyMinutes: req.body.humanLikelyMinutes,
            humanHighMinutes: req.body.humanHighMinutes,
            ...authorColumns(req),
          })
          .returning();
        await logWrite(
          txDb,
          req,
          companyId,
          "issue.estimate_created",
          {
            estimateId: created!.id,
            source: "manual",
            humanLowMinutes: created!.humanLowMinutes,
            humanLikelyMinutes: created!.humanLikelyMinutes,
            humanHighMinutes: created!.humanHighMinutes,
          },
          publications,
        );
        return created!;
      });
      for (const publication of publications) publishActivity(publication);
      res.status(201).json({ estimate, effective: estimate });
    },
  );

  router.put(
    "/companies/:companyId/issues/:issueId/effort-actual",
    requireEstimatesEnabled,
    validate(upsertEffortActualSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const issueId = req.params.issueId as string;
      await assertCanWrite(req, companyId, issueId);
      const publications: ActivityPublication[] = [];
      const actual = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const now = new Date();
        const [saved] = await txDb
          .insert(issueEffortActuals)
          .values({ companyId, issueId, humanMinutes: req.body.humanMinutes, ...authorColumns(req), createdAt: now, updatedAt: now })
          .onConflictDoUpdate({
            target: issueEffortActuals.issueId,
            set: { humanMinutes: req.body.humanMinutes, ...authorColumns(req), updatedAt: now },
          })
          .returning();
        await logWrite(txDb, req, companyId, "issue.effort_actual_set", { actualId: saved!.id, humanMinutes: saved!.humanMinutes }, publications);
        return saved!;
      });
      for (const publication of publications) publishActivity(publication);
      res.json({ actual });
    },
  );

  router.post("/companies/:companyId/issues/:issueId/estimates/generate", requireEstimatesEnabled, async (req, res) => {
    const companyId = req.params.companyId as string;
    const issueId = req.params.issueId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board") throw forbidden("Only board users can generate estimates");
    await assertCanWrite(req, companyId, issueId);
    const issue = await loadIssueInCompany(companyId, issueId);
    const result = await historyEstimateProvider(db).estimate({
      companyId,
      issue,
      canRead: async (candidate) =>
        (
          await access.decide({ actor: req.actor, action: "issue:read", resource: resourceForIssue(candidate), scope: scopeForIssue(candidate) })
        ).allowed,
    });
    const publications: ActivityPublication[] = [];
    const estimate = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const [created] = await txDb.insert(issueEstimates).values({
        companyId,
        issueId,
        source: "history",
        provider: result.provider,
        status: result.humanLowMinutes != null ? "active" : "failed",
        humanLowMinutes: result.humanLowMinutes,
        humanLikelyMinutes: result.humanLikelyMinutes,
        humanHighMinutes: result.humanHighMinutes,
        agentLowMinutes: result.agentLowMinutes,
        agentHighMinutes: result.agentHighMinutes,
        confidence: result.confidence,
        reasons: result.reasons,
        inputsUsed: { group: result.group, sampleSize: result.sampleSize },
        ...authorColumns(req),
      }).returning();
      await logWrite(txDb, req, companyId, "issue.estimate_generated", {
        estimateId: created!.id,
        source: "history",
        sampleSize: result.sampleSize,
      }, publications);
      return created!;
    });
    for (const publication of publications) publishActivity(publication);
    const rows = await db.select().from(issueEstimates)
      .where(and(eq(issueEstimates.companyId, companyId), eq(issueEstimates.issueId, issueId)))
      .orderBy(desc(issueEstimates.createdAt), desc(issueEstimates.id));
    res.status(201).json({ estimate, effective: selectEffectiveEstimate(rows) });
  });

  router.get("/companies/:companyId/estimates/quality", requireEstimatesEnabled, async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({ actor: req.actor, action: "company_scope:read", resource: { type: "company", companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    res.json(await estimateQuality(db, companyId));
  });

  return router;
}
