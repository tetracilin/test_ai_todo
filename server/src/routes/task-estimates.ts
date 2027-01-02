import { Router, type Request, type RequestHandler } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companyMemberships, estimatorExperience, estimatorSettings, issueEffortActuals, issueEstimates, issues } from "@paperclipai/db";
import { DEFAULT_ESTIMATOR_MINUTES_PER_MAN_DAY, estimatorExperienceSchema, estimatorSettingsSchema, manualEstimateRangeSchema, upsertEffortActualSchema, type EstimatorInputKey } from "@paperclipai/shared";
import { forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService, heartbeatService, instanceSettingsService, logActivity, publishActivity } from "../services/index.js";
import type { ActivityPublication } from "../services/activity-log.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import { estimateGenerationService } from "../services/task-estimate-model.js";
import { estimateQuality, filterEstimatorInputs, historyEstimateProvider, resolveEstimatorInputs, similarPastRunMinutes, type EstimateProvider, type EstimatorAllowedInputs, type EstimatorSourceIssue } from "../services/task-estimator.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

type EstimateRow = typeof issueEstimates.$inferSelect;
type EstimatorSettingsView = { companyId: string; enabled: boolean; provider: string; minutesPerManDay: number; allowedInputs: EstimatorAllowedInputs };

/** A manual estimate always wins; otherwise the newest active estimate counts. */
export function selectEffectiveEstimate(estimates: EstimateRow[]): EstimateRow | null {
  return (
    estimates.find((estimate) => estimate.source === "manual") ??
    estimates.find((estimate) => estimate.status === "active") ??
    null
  );
}

export function taskEstimateRoutes(
  db: Db,
  estimateProvider: (db: Db) => EstimateProvider = historyEstimateProvider,
  opts: { heartbeat?: IssueAssignmentWakeupDeps } = {},
) {
  const router = Router();
  const access = accessService(db);
  const settings = instanceSettingsService(db);
  const heartbeat = opts.heartbeat ?? heartbeatService(db);
  const generations = estimateGenerationService(db);

  async function loadEstimatorSettings(companyId: string): Promise<EstimatorSettingsView> {
    const [row] = await db.select().from(estimatorSettings).where(eq(estimatorSettings.companyId, companyId));
    return { companyId, enabled: row?.enabled ?? false, provider: row?.provider ?? "history", minutesPerManDay: row?.minutesPerManDay ?? DEFAULT_ESTIMATOR_MINUTES_PER_MAN_DAY, allowedInputs: resolveEstimatorInputs(row?.allowedInputs) };
  }

  /** The company switch works in addition to the instance flag: both must be on. */
  const requireEstimatesEnabled: RequestHandler = async (req, _res, next) => {
    if ((await settings.getExperimental()).enableTaskEstimates !== true) return next(notFound("Task estimates are not enabled"));
    if (!(await loadEstimatorSettings(req.params.companyId as string)).enabled) return next(notFound("Task estimates are not enabled for this company"));
    next();
  };

  async function isCompanyAdmin(req: Request, companyId: string) {
    if (req.actor.type !== "board") return false;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return true;
    const membership = req.actor.userId ? await access.getMembership(companyId, "user", req.actor.userId) : null;
    return membership?.status === "active" && (membership.membershipRole === "owner" || membership.membershipRole === "admin");
  }
  function assertBoardCompany(req: Request, companyId: string) { assertBoard(req); assertCompanyAccess(req, companyId); }
  async function requireCompanyAdmin(req: Request, companyId: string) {
    assertBoardCompany(req, companyId); if (!(await isCompanyAdmin(req, companyId))) throw forbidden("Only company admins can change estimator settings");
  }
  async function logCompanyActivity(req: Request, companyId: string, action: string, details: Record<string, unknown>) {
    const actor = getActorInfo(req);
    await logActivity(db, { companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId, runId: actor.runId, agentApiKeyId: actor.agentApiKeyId, action, entityType: "company", entityId: companyId, details });
  }
  type IssueScope = {
    id: string;
    companyId: string;
    projectId: string | null;
    parentId: string | null;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    status: string;
  };

  async function loadIssueInCompany(companyId: string, issueId: string): Promise<IssueScope & { description: string | null }> {
    const [issue] = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        status: issues.status,
        description: issues.description,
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

  async function providerInputsFor(companyId: string, issue: IssueScope & { description: string | null }, allowed: EstimatorAllowedInputs) {
    const subject = issue.assigneeAgentId ? { agentId: issue.assigneeAgentId, userId: null } : issue.assigneeUserId ? { agentId: null, userId: issue.assigneeUserId } : null;
    const [experienceRow] = subject ? await db.select({ level: estimatorExperience.level }).from(estimatorExperience).where(and(eq(estimatorExperience.companyId, companyId), subject.agentId ? eq(estimatorExperience.agentId, subject.agentId) : eq(estimatorExperience.userId, subject.userId!))) : [];
    // Clarity is rated by the model provider later; past runs arrive with that provider too.
    const inputs = filterEstimatorInputs(allowed, { who: subject ? { kind: subject.agentId ? "agent" : "user", id: subject.agentId ?? subject.userId } : undefined, experience: experienceRow?.level ?? undefined, description: issue.description?.trim() || undefined });
    // The provider goes only the fields the company allows: never the description, and the assignee only while `who` is on.
    return { inputs, providerIssue: { id: issue.id, projectId: issue.projectId, status: issue.status, assigneeAgentId: allowed.who ? issue.assigneeAgentId : null, assigneeUserId: allowed.who ? issue.assigneeUserId : null } };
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
    await generations.finalizeTimedOutGenerations(companyId, issueId);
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
    const estimator = await loadEstimatorSettings(companyId);
    const { inputs, providerIssue } = await providerInputsFor(companyId, issue, estimator.allowedInputs);
    const canRead = async (candidate: EstimatorSourceIssue) => (await access.decide({ actor: req.actor, action: "issue:read", resource: resourceForIssue(candidate), scope: scopeForIssue(candidate) })).allowed;
    if (estimator.provider === "model") {
      // Past runs go the model as numbers only; a switched-off input is never read or sent.
      const pastRuns = estimator.allowedInputs.pastRuns ? await similarPastRunMinutes(db, { companyId, issue: providerIssue, inputs, canRead }) : null;
      const modelInputs = filterEstimatorInputs(estimator.allowedInputs, { ...inputs, pastRuns: pastRuns ?? undefined });
      const requested = await generations.requestGeneration({ companyId, issueId, inputs: modelInputs, inputKeys: Object.keys(modelInputs) as EstimatorInputKey[], actorUserId: req.actor.userId ?? null });
      await logWrite(db, req, companyId, "issue.estimate_generation_requested", { generationIssueId: requested.generationIssue.id, alreadyGenerating: requested.alreadyGenerating, inputs: Object.keys(modelInputs) }, []);
      if (!requested.alreadyGenerating) {
        await queueIssueAssignmentWakeup({
          heartbeat,
          issue: { id: requested.generationIssue.id, assigneeAgentId: requested.generationIssue.assigneeAgentId ?? null, status: requested.generationIssue.status },
          reason: "task_estimate_generation_requested", mutation: "issue.estimate_generate", contextSource: "task-estimate.generate",
          requestedByActorType: "user", requestedByActorId: req.actor.userId ?? null, taskKey: `task-estimate:${companyId}:${requested.generationIssue.id}`, rethrowOnError: true,
        });
      }
      const issueRow = requested.generationIssue;
      res.status(requested.alreadyGenerating ? 200 : 202).json({
        alreadyGenerating: requested.alreadyGenerating,
        generationIssue: { id: issueRow.id, identifier: issueRow.identifier ?? null, title: issueRow.title, status: issueRow.status, assigneeAgentId: issueRow.assigneeAgentId ?? null },
      });
      return;
    }
    const result = await estimateProvider(db).estimate({
      companyId,
      issue: providerIssue,
      inputs,
      pastRuns: estimator.allowedInputs.pastRuns,
      canRead,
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
        inputsUsed: { group: result.group, sampleSize: result.sampleSize, inputs: Object.keys(inputs) },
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

  // Only the run of the linked generation task may write the model result.
  router.put("/companies/:companyId/issues/:issueId/estimates/model-result", requireEstimatesEnabled, async (req, res) => {
    const companyId = req.params.companyId as string, issueId = req.params.issueId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "agent") throw forbidden("Only the Estimator built-in agent may write an estimate");
    const actor = getActorInfo(req), estimate = await generations.submitModelEstimate({ companyId, issueId, agentId: actor.agentId ?? null, runId: actor.runId ?? null, body: req.body });
    await logWrite(db, req, companyId, "issue.estimate_generated", { estimateId: estimate.id, source: "model", model: estimate.model }, []);
    res.status(201).json({ estimate });
  });

  router.get("/companies/:companyId/estimates/quality", requireEstimatesEnabled, async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({ actor: req.actor, action: "company_scope:read", resource: { type: "company", companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    res.json(await estimateQuality(db, companyId));
  });

  // Settings stay editable while the instance flag is off, so a company can configure ahead.
  router.get("/companies/:companyId/estimator-settings", async (req, res) => {
    const companyId = req.params.companyId as string; assertBoardCompany(req, companyId);
    res.json({ settings: await loadEstimatorSettings(companyId), canEdit: await isCompanyAdmin(req, companyId) });
  });

  router.put("/companies/:companyId/estimator-settings", validate(estimatorSettingsSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await requireCompanyAdmin(req, companyId);
    const { enabled, provider, minutesPerManDay, allowedInputs } = req.body as { enabled: boolean; provider?: "history" | "model"; minutesPerManDay: number; allowedInputs?: Partial<EstimatorAllowedInputs> };
    // Merge the input switches inside the upsert, so two concurrent saves cannot restore a switched-off input.
    const merged = sql`coalesce(${estimatorSettings.allowedInputs}, '{}'::jsonb) || ${JSON.stringify(allowedInputs ?? {})}::jsonb`;
    const [saved] = await db.insert(estimatorSettings).values({ companyId, enabled, provider: provider ?? "history", minutesPerManDay, allowedInputs: resolveEstimatorInputs(allowedInputs) })
      .onConflictDoUpdate({ target: estimatorSettings.companyId, set: { enabled, minutesPerManDay, allowedInputs: merged, updatedAt: new Date(), ...(provider ? { provider } : {}) } }).returning();
    const view: EstimatorSettingsView = { companyId, enabled: saved!.enabled, provider: saved!.provider, minutesPerManDay: saved!.minutesPerManDay, allowedInputs: resolveEstimatorInputs(saved!.allowedInputs) };
    await logCompanyActivity(req, companyId, "company.estimator_settings_updated", { enabled: view.enabled, minutesPerManDay: view.minutesPerManDay, allowedInputs: view.allowedInputs });
    res.json({ settings: view });
  });
  router.get("/companies/:companyId/estimator-experience/me", async (req, res) => {
    const companyId = req.params.companyId as string; assertBoardCompany(req, companyId);
    const userId = req.actor.userId ?? null;
    const [row] = userId ? await db.select({ level: estimatorExperience.level }).from(estimatorExperience).where(and(eq(estimatorExperience.companyId, companyId), eq(estimatorExperience.userId, userId))) : [];
    res.json({ level: row?.level ?? null });
  });
  router.put("/companies/:companyId/estimator-experience", validate(estimatorExperienceSchema), async (req, res) => {
    const companyId = req.params.companyId as string; await requireCompanyAdmin(req, companyId);
    const { subjectType, subjectId, level } = req.body as { subjectType: "user" | "agent"; subjectId: string; level: number | null };
    const exists = subjectType === "user"
      ? (await db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, subjectId), eq(companyMemberships.status, "active")))).length > 0
      : (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, subjectId)))).length > 0;
    if (!exists) throw notFound(subjectType === "user" ? "Company member not found" : "Agent not found");
    const now = new Date(), subjectColumn = subjectType === "user" ? estimatorExperience.userId : estimatorExperience.agentId;
    if (level === null) await db.delete(estimatorExperience).where(and(eq(estimatorExperience.companyId, companyId), eq(subjectColumn, subjectId)));
    else if (subjectType === "user") await db.insert(estimatorExperience).values({ companyId, userId: subjectId, level, createdAt: now, updatedAt: now }).onConflictDoUpdate({ target: [estimatorExperience.companyId, estimatorExperience.userId], set: { level, updatedAt: now } });
    else await db.insert(estimatorExperience).values({ companyId, agentId: subjectId, level, createdAt: now, updatedAt: now }).onConflictDoUpdate({ target: [estimatorExperience.companyId, estimatorExperience.agentId], set: { level, updatedAt: now } });
    // Logged without the level itself: only who changed it and for which subject.
    await logCompanyActivity(req, companyId, "company.estimator_experience_updated", { subjectType, subjectId });
    res.json({ experience: { subjectType, subjectId, level } });
  });

  return router;
}
