import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueEstimates } from "@paperclipai/db";
import { ESTIMATOR_INPUT_KEYS, type EstimatorInputKey } from "@paperclipai/shared";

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
  const [row] = await db.select({ id: issueEstimates.id }).from(issueEstimates)
    .where(and(eq(issueEstimates.companyId, companyId), sql`${issueEstimates.inputsUsed}->>'generationIssueId' = ${generationIssueId}`)).limit(1);
  return Boolean(row);
}
/** Appends a failed model estimate so the reason is shown and the last estimate stays. */
export async function recordFailedModelEstimate(db: Db, input: { companyId: string; issueId: string; generationIssueId: string; reason: string; model?: string | null }) {
  if (await hasEstimateGenerationResult(db, input.companyId, input.generationIssueId)) return null;
  const [created] = await db.insert(issueEstimates).values({
    companyId: input.companyId, issueId: input.issueId, source: "model", provider: ESTIMATOR_BUILT_IN_KEY, model: input.model ?? null,
    status: "failed", reasons: [input.reason], inputsUsed: { generationIssueId: input.generationIssueId },
  }).returning();
  return created ?? null;
}
export async function finalizeEstimateGenerationsForStalledIssue(db: Db, issue: { id: string; companyId: string; identifier: string | null; title: string; status: string; description: string | null }) {
  if (!STALLED_STATUSES.has(issue.status)) return [];
  const payload = parseEstimateGenerationPayload(issue.description);
  if (!payload || payload.generationIssueId !== issue.id || payload.companyId !== issue.companyId) return [];
  const label = issue.identifier ? `${issue.identifier}: ${issue.title}` : issue.title;
  const reason = issue.status === "blocked"
    ? `Estimate generation task ${label} was blocked before writing an estimate.`
    : `Estimate generation task ${label} finished without writing an estimate.`;
  const failed = await recordFailedModelEstimate(db, { companyId: issue.companyId, issueId: payload.issueId, generationIssueId: issue.id, reason });
  return failed ? [failed] : [];
}
