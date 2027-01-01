import { and, eq, sql } from "drizzle-orm";
import { agents, issueEstimates, issues, type Db } from "@paperclipai/db";
import { ESTIMATOR_INPUT_KEYS, type EstimatorInputKey } from "@paperclipai/shared";
import { logActivity } from "./activity-log.js";
import { readBuiltInAgentMarker } from "./built-in-agent-metadata.js";

export const ESTIMATOR_BUILT_IN_KEY = "estimator", TASK_ESTIMATE_GENERATION_KIND = "task_estimate";
export const ESTIMATE_GENERATION_TIMEOUT_MS = 5 * 60 * 1000, ESTIMATE_GENERATION_TIMEOUT_REASON = "The estimate request timed out after 5 minutes.";
const STALLED_STATUSES = new Set(["done", "cancelled", "blocked"]);

export interface EstimateGenerationPayload { kind: typeof TASK_ESTIMATE_GENERATION_KIND; companyId: string; issueId: string; generationIssueId: string | null; inputs: Record<string, unknown>; inputKeys: EstimatorInputKey[]; }
/** Reads the request payload a hidden estimate task carries in its description. */
export function parseEstimateGenerationPayload(description: string | null | undefined): EstimateGenerationPayload | null {
  const match = description?.match(/```json\n([\s\S]*?)\n```/);
  if (!match?.[1]) return null;
  try {
    const raw = JSON.parse(match[1]) as Record<string, unknown>;
    if (raw.kind !== TASK_ESTIMATE_GENERATION_KIND || typeof raw.companyId !== "string" || typeof raw.issueId !== "string") return null;
    const inputs = raw.inputs && typeof raw.inputs === "object" && !Array.isArray(raw.inputs) ? (raw.inputs as Record<string, unknown>) : {};
    const inputKeys = Array.isArray(raw.inputKeys) ? raw.inputKeys.filter((key): key is EstimatorInputKey => typeof key === "string" && (ESTIMATOR_INPUT_KEYS as readonly string[]).includes(key)) : [];
    return { kind: TASK_ESTIMATE_GENERATION_KIND, companyId: raw.companyId, issueId: raw.issueId, generationIssueId: typeof raw.generationIssueId === "string" ? raw.generationIssueId : null, inputs, inputKeys };
  } catch { return null; }
}
export async function hasEstimateGenerationResult(db: Db, companyId: string, generationIssueId: string) {
  const [row] = await db.select({ id: issueEstimates.id }).from(issueEstimates).where(and(eq(issueEstimates.companyId, companyId), sql`${issueEstimates.inputsUsed}->>'generationIssueId' = ${generationIssueId}`)).limit(1); return Boolean(row);
}
/** Locks the generation task row and proves it is a hidden task the server assigned to the estimator agent, naming a real target of the same company. */
export async function lockEstimateGenerationTask(db: Db, companyId: string, generationIssueId: string, issueId?: string) {
  const [task] = await db.select().from(issues).where(and(eq(issues.id, generationIssueId), eq(issues.companyId, companyId))).for("update");
  const payload = parseEstimateGenerationPayload(task?.description);
  if (!task || !payload || !task.hiddenAt || !task.assigneeAgentId || payload.generationIssueId !== task.id || payload.companyId !== companyId || (issueId && payload.issueId !== issueId)) return null;
  const [agent] = await db.select({ metadata: agents.metadata }).from(agents).where(and(eq(agents.id, task.assigneeAgentId), eq(agents.companyId, companyId)));
  if (readBuiltInAgentMarker(agent?.metadata)?.key !== ESTIMATOR_BUILT_IN_KEY) return null;
  const [target] = await db.select({ id: issues.id }).from(issues).where(and(eq(issues.id, payload.issueId), eq(issues.companyId, companyId)));
  return target ? { task, payload } : null;
}
/** Inserts a failed model estimate and logs it; the caller holds the generation row lock and has checked for an existing result. */
export async function insertFailedModelEstimate(db: Db, input: { companyId: string; issueId: string; generationIssueId: string; reason: string; model?: string | null }) {
  if (await hasEstimateGenerationResult(db, input.companyId, input.generationIssueId)) return null;
  const [created] = await db.insert(issueEstimates).values({ companyId: input.companyId, issueId: input.issueId, source: "model", provider: ESTIMATOR_BUILT_IN_KEY, model: input.model ?? null, status: "failed", reasons: [input.reason], inputsUsed: { generationIssueId: input.generationIssueId } }).returning();
  if (!created) return null;
  await logActivity(db, { companyId: input.companyId, actorType: "system", actorId: ESTIMATOR_BUILT_IN_KEY, action: "issue.estimate_failed", entityType: "issue", entityId: input.issueId, details: { estimateId: created.id, generationIssueId: input.generationIssueId, reason: input.reason.slice(0, 300) } });
  return created;
}
/** Appends a failed model estimate in its own transaction so the reason is shown and the last estimate stays. */
export async function recordFailedModelEstimate(db: Db, input: { companyId: string; issueId: string; generationIssueId: string; reason: string; model?: string | null }) {
  return db.transaction(async (tx) => { const txDb = tx as unknown as Db; return (await lockEstimateGenerationTask(txDb, input.companyId, input.generationIssueId, input.issueId)) ? insertFailedModelEstimate(txDb, input) : null; });
}
export async function finalizeEstimateGenerationsForStalledIssue(db: Db, issue: { id: string; companyId: string; identifier: string | null; title: string; status: string; description: string | null }) {
  if (!STALLED_STATUSES.has(issue.status)) return [];
  const payload = parseEstimateGenerationPayload(issue.description);
  if (!payload || payload.generationIssueId !== issue.id || payload.companyId !== issue.companyId) return [];
  const label = issue.identifier ? `${issue.identifier}: ${issue.title}` : issue.title;
  const reason = issue.status === "blocked" ? `Estimate generation task ${label} was blocked before writing an estimate.` : `Estimate generation task ${label} finished without writing an estimate.`;
  const failed = await recordFailedModelEstimate(db, { companyId: issue.companyId, issueId: payload.issueId, generationIssueId: issue.id, reason });
  return failed ? [failed] : [];
}
