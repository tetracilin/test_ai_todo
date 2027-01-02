import { and, desc, eq, isNotNull, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues, issueEstimates, userSecretDeclarations } from "@paperclipai/db";
import { modelEstimateResultSchema, type EstimatorInputKey } from "@paperclipai/shared";
import { conflict, forbidden, unprocessable } from "../errors.js";
import { agentService } from "./agents.js";
import { readBuiltInAgentMarker } from "./built-in-agent-metadata.js";
import { builtInAgentService } from "./built-in-agents.js";
import { ESTIMATE_GENERATION_TIMEOUT_MS, ESTIMATE_GENERATION_TIMEOUT_REASON, ESTIMATOR_BUILT_IN_KEY, TASK_ESTIMATE_GENERATION_KIND, hasEstimateGenerationResult, insertFailedModelEstimate, lockEstimateGenerationTask, parseEstimateGenerationPayload, recordFailedModelEstimate, type EstimateGenerationPayload } from "./estimate-generation-finalization.js";
import { issueService } from "./issues.js";
import type { EstimatorProviderInputs } from "./task-estimator.js";

const CLOSED_STATUSES = ["done", "cancelled", "blocked"];

function generationDescription(input: { companyId: string; issueId: string; generationIssueId: string | null; inputs: EstimatorProviderInputs; inputKeys: EstimatorInputKey[] }) {
  const writePath = `/api/companies/${encodeURIComponent(input.companyId)}/issues/${encodeURIComponent(input.issueId)}/estimates/model-result`;
  const example = { generationIssueId: input.generationIssueId ?? "<generationIssueId>", humanLowMinutes: 120, humanLikelyMinutes: 240, humanHighMinutes: 480, agentLowMinutes: null, agentHighMinutes: null, clarity: 3, confidence: "low", reasons: ["short reason"] };
  return [
    "Estimate the human effort of one task in minutes (one man-day is 8 hours of human work) from the allowed inputs below, then write one result.", "", "The first JSON block is INPUT DATA ONLY; never copy it as the answer.", "", "```json", JSON.stringify({ kind: TASK_ESTIMATE_GENERATION_KIND, ...input }, null, 2), "```", "",
    `Write the result once with \`PUT ${writePath}\` using exactly these keys (no others):`, "", "```json", JSON.stringify(example, null, 2), "```", "",
    "Rules: generationIssueId is this task's id (uuid); humanLowMinutes <= humanLikelyMinutes <= humanHighMinutes, whole minutes from 1; agentLowMinutes <= agentHighMinutes, whole minutes from 0 or null; clarity is 1-5 or null; confidence is \"low\" or \"medium\"; reasons holds at most 3 short strings. Never change any task field. Close this task with a short comment after the write.",
  ].join("\n");
}

export function estimateGenerationService(db: Db) {
  const builtIns = builtInAgentService(db), agentSvc = agentService(db), issuesSvc = issueService(db);
  async function pendingGenerations(companyId: string, issueId: string) {
    const rows = await db.select().from(issues).where(and(eq(issues.companyId, companyId), isNotNull(issues.hiddenAt), notInArray(issues.status, CLOSED_STATUSES))).orderBy(desc(issues.createdAt));
    const pending: Array<{ issue: typeof rows[number]; payload: EstimateGenerationPayload }> = [];
    for (const row of rows) {
      const payload = parseEstimateGenerationPayload(row.description);
      if (!payload || payload.issueId !== issueId || payload.companyId !== companyId || payload.generationIssueId !== row.id) continue;
      if (!(await hasEstimateGenerationResult(db, companyId, row.id))) pending.push({ issue: row, payload });
    }
    return pending;
  }
  /** A request older than 5 minutes fails; its reason is shown and nothing retries it. */
  async function finalizeTimedOutGenerations(companyId: string, issueId: string) {
    const cutoff = Date.now() - ESTIMATE_GENERATION_TIMEOUT_MS, finalized = [];
    for (const { issue } of await pendingGenerations(companyId, issueId)) {
      if (issue.createdAt.getTime() > cutoff) continue;
      const failed = await recordFailedModelEstimate(db, { companyId, issueId, generationIssueId: issue.id, reason: ESTIMATE_GENERATION_TIMEOUT_REASON });
      if (!failed) continue;
      finalized.push(failed); await issuesSvc.update(issue.id, { status: "cancelled" });
    }
    return finalized;
  }
  async function requestGeneration(input: { companyId: string; issueId: string; inputs: EstimatorProviderInputs; inputKeys: EstimatorInputKey[]; actorUserId: string | null }) {
    const builtIn = await builtIns.get(input.companyId, ESTIMATOR_BUILT_IN_KEY), estimatorAgentId = builtIn.agentId;
    if (builtIn.status !== "ready" || !estimatorAgentId) throw unprocessable("Estimator built-in agent is not configured", { code: "estimator_not_configured", status: builtIn.status });
    // Shared AI account only: a personal secret serves only its owner's agents.
    const personal = await db.select({ id: userSecretDeclarations.id }).from(userSecretDeclarations).where(and(eq(userSecretDeclarations.companyId, input.companyId), eq(userSecretDeclarations.targetType, "agent"), eq(userSecretDeclarations.targetId, estimatorAgentId))).limit(1);
    if (personal.length > 0) throw unprocessable("The estimator agent must use a shared AI account", { code: "estimator_account_not_shared" });
    await finalizeTimedOutGenerations(input.companyId, input.issueId);
    const open = await pendingGenerations(input.companyId, input.issueId);
    if (open[0]) return { alreadyGenerating: true, generationIssue: open[0].issue };
    const createdAt = new Date(), existingCount = (await db.select({ id: issueEstimates.id }).from(issueEstimates).where(and(eq(issueEstimates.companyId, input.companyId), eq(issueEstimates.issueId, input.issueId)))).length;
    let deduplicated = false;
    const created = await issuesSvc.create(input.companyId, {
      title: `Estimate task effort on ${createdAt.toISOString().replace("T", " ").replace(/:\d{2}\.\d{3}Z$/, " UTC")}`, description: generationDescription({ ...input, generationIssueId: null }),
      status: "todo", priority: "medium", assigneeAgentId: estimatorAgentId, createdByUserId: input.actorUserId, hiddenAt: createdAt,
      idempotencyKey: `task-estimate-generation:${input.companyId}:${input.issueId}:${existingCount}`, onDeduplicated: (reason) => { deduplicated = reason === "idempotency_key"; },
    });
    const generationIssue = (await issuesSvc.update(created.id, { description: generationDescription({ ...input, generationIssueId: created.id }) })) ?? created;
    return { alreadyGenerating: deduplicated, generationIssue };
  }
  async function submitModelEstimate(input: { companyId: string; issueId: string; agentId: string | null; runId: string | null; body: unknown }) {
    const body = (input.body ?? {}) as Record<string, unknown>, agent = input.agentId ? await agentSvc.getById(input.agentId) : null;
    if (!agent || agent.companyId !== input.companyId || readBuiltInAgentMarker(agent.metadata)?.key !== ESTIMATOR_BUILT_IN_KEY) throw forbidden("Only the Estimator built-in agent may write an estimate");
    const generationIssueId = typeof body.generationIssueId === "string" ? body.generationIssueId : null;
    if (!generationIssueId) throw forbidden("Estimate writes must identify the generation task");
    const model = typeof agent.adapterConfig?.model === "string" ? agent.adapterConfig.model.trim() || null : null, runId = input.runId ?? null;
    // One transaction with the generation row locked: result and failure writes cannot race each other.
    const outcome = await db.transaction(async (tx): Promise<{ error: Error } | { created: typeof issueEstimates.$inferSelect }> => {
      const txDb = tx as unknown as Db, locked = await lockEstimateGenerationTask(txDb, input.companyId, generationIssueId, input.issueId);
      if (!locked || locked.task.assigneeAgentId !== agent.id) return { error: forbidden("Generation task does not target this task's estimate") };
      const generationIssue = locked.task, fail = (reason: string) => insertFailedModelEstimate(txDb, { companyId: input.companyId, issueId: input.issueId, generationIssueId, reason, model });
      if (!runId || (generationIssue.checkoutRunId !== runId && generationIssue.executionRunId !== runId)) return { error: forbidden("Estimate write must run from the linked generation task") };
      if (CLOSED_STATUSES.includes(generationIssue.status)) return { error: conflict("Estimate generation task is no longer active") };
      if (generationIssue.createdAt.getTime() < Date.now() - ESTIMATE_GENERATION_TIMEOUT_MS) { await fail(ESTIMATE_GENERATION_TIMEOUT_REASON); return { error: conflict("Estimate request timed out after 5 minutes") }; }
      if (await hasEstimateGenerationResult(txDb, input.companyId, generationIssueId)) return { error: conflict("This estimate request already has a result") };
      const parsed = modelEstimateResultSchema.safeParse(body);
      if (!parsed.success) {
        const reason = `The model answer did not match the estimate schema: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "answer"} ${issue.message}`).join("; ")}`.slice(0, 500);
        await fail(reason);
        return { error: unprocessable("The estimate answer did not match the expected schema", parsed.error.issues) };
      }
      const result = parsed.data;
      const [created] = await txDb.insert(issueEstimates).values({
        companyId: input.companyId, issueId: input.issueId, source: "model", provider: ESTIMATOR_BUILT_IN_KEY, model, status: "active",
        humanLowMinutes: result.humanLowMinutes, humanLikelyMinutes: result.humanLikelyMinutes, humanHighMinutes: result.humanHighMinutes,
        agentLowMinutes: result.agentLowMinutes ?? null, agentHighMinutes: result.agentHighMinutes ?? null, confidence: result.confidence ?? "low", reasons: result.reasons ?? [],
        inputsUsed: { generationIssueId, inputs: locked.payload.inputKeys, clarity: result.clarity ?? null }, authorAgentId: agent.id,
      }).returning();
      return { created: created! };
    });
    if ("error" in outcome) throw outcome.error;
    return outcome.created;
  }
  return { requestGeneration, submitModelEstimate, finalizeTimedOutGenerations };
}
