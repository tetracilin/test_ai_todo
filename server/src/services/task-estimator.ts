import { and, desc, eq, gt, inArray, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, issueEffortActuals, issueEstimates, issues } from "@paperclipai/db";
import { DEFAULT_ESTIMATOR_ALLOWED_INPUTS, ESTIMATOR_INPUT_KEYS, type EstimatorInputKey } from "@paperclipai/shared";
import { costService } from "./costs.js";
import { visibleIssueCondition } from "./issue-visibility.js";

export type EstimatorDestination = "local" | "existing_provider" | "new_third_party";
export type SimilarGroup = "assignee_project" | "assignee" | "project" | "company";
export type EstimateConfidence = "low" | "medium";
export type EstimatorAllowedInputs = Record<EstimatorInputKey, boolean>;
/** What a provider may receive; a switched-off input is absent from the object. */
export type EstimatorProviderInputs = Partial<Record<EstimatorInputKey, unknown>>;
export const MIN_SIMILAR_TASKS = 5, WIDE_RANGE_SIMILAR_TASKS = 10, MAX_SIMILAR_TASKS = 50;
const GROUP_PAGE_SIZE = 100;
/** Stored input switches over the defaults (all on); anything not a known boolean is ignored. */
export function resolveEstimatorInputs(value: unknown): EstimatorAllowedInputs {
  const allowed = { ...DEFAULT_ESTIMATOR_ALLOWED_INPUTS };
  if (!value || typeof value !== "object" || Array.isArray(value)) return allowed;
  for (const key of ESTIMATOR_INPUT_KEYS) {
    const flag = (value as Record<string, unknown>)[key];
    if (typeof flag === "boolean") allowed[key] = flag;
  }
  return allowed;
}
/** Keeps only the allowed inputs that have a value; a disabled key is absent, never null. */
export function filterEstimatorInputs(allowed: EstimatorAllowedInputs, facts: EstimatorProviderInputs): EstimatorProviderInputs {
  const kept: EstimatorProviderInputs = {};
  for (const key of ESTIMATOR_INPUT_KEYS) {
    if (allowed[key] && facts[key] != null) kept[key] = facts[key];
  }
  return kept;
}

export interface EstimatorIssue { id: string; projectId: string | null; assigneeAgentId: string | null; assigneeUserId: string | null; status: string; }
export interface EstimatorSourceIssue extends EstimatorIssue { companyId: string; parentId: string | null; }
export interface EstimatorInput {
  companyId: string; issue: EstimatorIssue;
  /** Only the inputs the company allows; a switched-off input is absent. */
  inputs?: EstimatorProviderInputs;
  /** False when the company switched off past run times: no run data is read or returned. */
  pastRuns?: boolean;
  /** Returns false for a candidate task the actor may not see; such tasks never count. */
  canRead?: (issue: EstimatorSourceIssue) => Promise<boolean>;
}
export interface EstimateResult {
  provider: string; destination: EstimatorDestination; humanLowMinutes: number | null; humanLikelyMinutes: number | null; humanHighMinutes: number | null;
  agentLowMinutes: number | null; agentHighMinutes: number | null; clarity: number | null; confidence: EstimateConfidence | null;
  reasons: string[]; openQuestions: string[]; sampleSize: number; group: SimilarGroup | null;
}
/** One estimator interface; the history provider is the first and runs locally. */
export interface EstimateProvider {
  readonly name: string; readonly destination: EstimatorDestination; estimate(input: EstimatorInput, signal?: AbortSignal): Promise<EstimateResult>;
}
export interface SimilarSample { projectId: string | null; assigneeAgentId: string | null; assigneeUserId: string | null; humanMinutes: number; }
type SampleRow = EstimatorSourceIssue & { humanMinutes: number };

export function median(values: number[]): number {
  const list = [...values].sort((a, b) => a - b), mid = Math.floor(list.length / 2);
  return list.length % 2 === 0 ? (list[mid - 1]! + list[mid]!) / 2 : list[mid]!;
}
/** Linear interpolation between the closest ranks of the sorted values. */
export function percentile(values: number[], p: number): number {
  const list = [...values].sort((a, b) => a - b), rank = (list.length - 1) * p, lo = Math.floor(rank);
  return list[lo]! + (list[Math.ceil(rank)]! - list[lo]!) * (rank - lo);
}
export function summarizeMinutes(values: number[]) {
  const samples = values.filter((value) => value > 0);
  if (samples.length < MIN_SIMILAR_TASKS) return null;
  const likely = Math.max(1, Math.round(median(samples)));
  if (samples.length < WIDE_RANGE_SIMILAR_TASKS) return { low: likely, likely, high: likely, confidence: "low" as const };
  const low = Math.min(likely, Math.max(1, Math.round(percentile(samples, 0.2))));
  const high = Math.max(likely, Math.round(percentile(samples, 0.8)));
  return { low, likely, high, confidence: high - low <= 0.5 * likely ? ("medium" as const) : ("low" as const) };
}
export function insufficientHistoryReason(sampleSize: number): string {
  return `Not enough history (${sampleSize} tasks)`;
}
/** Group priority: same assignee and project, same assignee, same project, the whole company. */
export function similarGroupOrder(issue: EstimatorIssue): SimilarGroup[] {
  const hasAssignee = issue.assigneeAgentId != null || issue.assigneeUserId != null;
  return [
    ...(hasAssignee && issue.projectId != null ? (["assignee_project"] as SimilarGroup[]) : []),
    ...(hasAssignee ? (["assignee"] as SimilarGroup[]) : []),
    ...(issue.projectId != null ? (["project"] as SimilarGroup[]) : []),
    "company",
  ];
}
export function matchesSimilarGroup(group: SimilarGroup, issue: EstimatorIssue, sample: SimilarSample): boolean {
  const sameAssignee = issue.assigneeAgentId ? sample.assigneeAgentId === issue.assigneeAgentId : issue.assigneeUserId != null && sample.assigneeUserId === issue.assigneeUserId;
  const sameProject = issue.projectId != null && sample.projectId === issue.projectId;
  return group === "assignee_project" ? sameAssignee && sameProject : group === "assignee" ? sameAssignee : group === "project" ? sameProject : true;
}
function similarGroupCondition(group: SimilarGroup, issue: EstimatorIssue): SQL[] {
  const sameAssignee = issue.assigneeAgentId ? eq(issues.assigneeAgentId, issue.assigneeAgentId) : eq(issues.assigneeUserId, issue.assigneeUserId!);
  if (group === "assignee_project") return [sameAssignee, eq(issues.projectId, issue.projectId!)];
  return group === "assignee" ? [sameAssignee] : group === "project" ? [eq(issues.projectId, issue.projectId!)] : [];
}
/** First group with enough samples wins; otherwise the widest count explains what is missing. */
export function selectSimilarGroup<T extends SimilarSample>(issue: EstimatorIssue, samples: T[]) {
  let companyCount = 0;
  for (const group of similarGroupOrder(issue)) {
    const matched = samples.filter((sample) => matchesSimilarGroup(group, issue, sample));
    if (group === "company") companyCount = matched.length;
    if (matched.length >= MIN_SIMILAR_TASKS) {
      const kept = matched.slice(0, MAX_SIMILAR_TASKS);
      return { group, samples: kept, sampleSize: kept.length };
    }
  }
  return { group: null as SimilarGroup | null, samples: [] as T[], sampleSize: companyCount };
}
const GROUP_LABELS: Record<SimilarGroup, string> = { assignee_project: "same assignee and project", assignee: "same assignee", project: "same project", company: "company" };
const EMPTY_RESULT: Omit<EstimateResult, "reasons" | "sampleSize"> = {
  provider: "history", destination: "local", humanLowMinutes: null, humanLikelyMinutes: null, humanHighMinutes: null,
  agentLowMinutes: null, agentHighMinutes: null, clarity: null, confidence: null, openQuestions: [], group: null,
};

/** Newest readable finished tasks of one group; pages past tasks hidden from the actor. */
async function similarGroupSamples(db: Db, group: SimilarGroup, input: EstimatorInput, signal?: AbortSignal) {
  const samples: SampleRow[] = [];
  for (let offset = 0; samples.length < MAX_SIMILAR_TASKS; offset += GROUP_PAGE_SIZE) {
    const page = await db.select({
      id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId,
      assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, status: issues.status, humanMinutes: issueEffortActuals.humanMinutes,
    }).from(issues)
      .innerJoin(issueEffortActuals, and(eq(issueEffortActuals.companyId, issues.companyId), eq(issueEffortActuals.issueId, issues.id)))
      .where(and(
        eq(issues.companyId, input.companyId), eq(issues.status, "done"), ne(issues.id, input.issue.id),
        visibleIssueCondition(), gt(issueEffortActuals.humanMinutes, 0), ...similarGroupCondition(group, input.issue),
      ))
      .orderBy(desc(issues.completedAt), desc(issues.id)).limit(GROUP_PAGE_SIZE).offset(offset);
    for (const row of page) {
      if (signal?.aborted) throw new Error("Estimate cancelled");
      if (!input.canRead || (await input.canRead(row))) samples.push(row);
      if (samples.length >= MAX_SIMILAR_TASKS) break;
    }
    if (page.length < GROUP_PAGE_SIZE) break;
  }
  return samples;
}
export function historyEstimateProvider(db: Db): EstimateProvider {
  const costs = costService(db);
  return {
    name: "history",
    destination: "local",
    async estimate(input: EstimatorInput, signal?: AbortSignal): Promise<EstimateResult> {
      let selection: { group: SimilarGroup; samples: SampleRow[] } | null = null;
      let companyCount = 0;
      // A missing `who` input means the company switched the assignee off: never group by it.
      const scoped = input.inputs && !("who" in input.inputs) ? { ...input, issue: { ...input.issue, assigneeAgentId: null, assigneeUserId: null } } : input;
      for (const group of similarGroupOrder(scoped.issue)) {
        const samples = await similarGroupSamples(db, group, scoped, signal);
        if (group === "company") companyCount = samples.length;
        if (samples.length >= MIN_SIMILAR_TASKS) { selection = { group, samples }; break; }
      }
      if (!selection) return { ...EMPTY_RESULT, reasons: [insufficientHistoryReason(companyCount)], sampleSize: companyCount };
      const human = summarizeMinutes(selection.samples.map((sample) => sample.humanMinutes))!;
      const agentMinutes: number[] = [];
      for (const sample of input.pastRuns === false ? [] : selection.samples) {
        if (signal?.aborted) throw new Error("Estimate cancelled");
        const minutes = Math.round((await costs.issueTreeSummary(input.companyId, sample.id)).runtimeMs / 60_000);
        if (minutes > 0) agentMinutes.push(minutes);
      }
      const agent = summarizeMinutes(agentMinutes);
      return {
        ...EMPTY_RESULT, humanLowMinutes: human.low, humanLikelyMinutes: human.likely, humanHighMinutes: human.high,
        agentLowMinutes: agent?.low ?? null, agentHighMinutes: agent?.high ?? null, confidence: human.confidence,
        reasons: [`Based on ${selection.samples.length} similar finished tasks (${GROUP_LABELS[selection.group]})`],
        sampleSize: selection.samples.length, group: selection.group,
      };
    },
  };
}
/** Agent run minutes of the nearest finished similar tasks, as numbers only; null when history is too small. */
export async function similarPastRunMinutes(db: Db, input: EstimatorInput, signal?: AbortSignal) {
  const costs = costService(db), scoped = input.inputs && !("who" in input.inputs) ? { ...input, issue: { ...input.issue, assigneeAgentId: null, assigneeUserId: null } } : input;
  for (const group of similarGroupOrder(scoped.issue)) {
    const samples = await similarGroupSamples(db, group, scoped, signal), agentMinutes: number[] = [];
    if (samples.length < MIN_SIMILAR_TASKS) continue;
    for (const sample of samples) {
      if (signal?.aborted) throw new Error("Estimate cancelled");
      const minutes = Math.round((await costs.issueTreeSummary(input.companyId, sample.id)).runtimeMs / 60_000);
      if (minutes > 0) agentMinutes.push(minutes);
    }
    return { group, sampleSize: samples.length, agentMinutes };
  }
  return null;
}
export interface QualitySample { humanMinutes: number; estimateLowMinutes: number; estimateLikelyMinutes: number; estimateHighMinutes: number; }
export function computeEstimateQuality(samples: QualitySample[]) {
  if (samples.length === 0) return { error: null, coverage: null, sampleSize: 0 };
  const ratios = samples.map((sample) => Math.max(sample.estimateLikelyMinutes / sample.humanMinutes, sample.humanMinutes / sample.estimateLikelyMinutes));
  const inside = samples.filter((sample) => sample.humanMinutes >= sample.estimateLowMinutes && sample.humanMinutes <= sample.estimateHighMinutes).length;
  return { error: Number(median(ratios).toFixed(2)), coverage: Number((inside / samples.length).toFixed(4)), sampleSize: samples.length };
}
/** Quality over finished tasks that had an estimate saved before their work started. */
export async function estimateQuality(db: Db, companyId: string) {
  const finished = await db
    .select({ issueId: issues.id, humanMinutes: issueEffortActuals.humanMinutes, startedAt: issues.startedAt })
    .from(issues)
    .innerJoin(issueEffortActuals, and(eq(issueEffortActuals.companyId, issues.companyId), eq(issueEffortActuals.issueId, issues.id)))
    .where(and(eq(issues.companyId, companyId), eq(issues.status, "done"), visibleIssueCondition(), isNotNull(issues.startedAt), gt(issueEffortActuals.humanMinutes, 0)));
  if (finished.length === 0) return computeEstimateQuality([]);
  const issueIds = finished.map((task) => task.issueId);
  // issues.startedAt is overwritten on every re-entry to in_progress; the earliest recorded start
  // (first in_progress update or checkout) marks when work on the task really began.
  const [rows, firstStarts] = await Promise.all([
    db.select().from(issueEstimates)
      .where(and(eq(issueEstimates.companyId, companyId), inArray(issueEstimates.issueId, issueIds)))
      .orderBy(desc(issueEstimates.createdAt), desc(issueEstimates.id)),
    db.select({ issueId: activityLog.entityId, firstStartMs: sql<number>`(extract(epoch from min(${activityLog.createdAt})) * 1000)::double precision` })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), inArray(activityLog.entityId, issueIds),
        or(eq(activityLog.action, "issue.checked_out"), and(
          eq(activityLog.action, "issue.updated"), sql`${activityLog.details}->>'status' = 'in_progress'`,
          sql`${activityLog.details}->'_previous'->>'status' IS DISTINCT FROM 'in_progress'`,
        )),
      )).groupBy(activityLog.entityId),
  ]);
  const firstStartByIssue = new Map(firstStarts.map((row) => [row.issueId, row.firstStartMs]));
  const estimatesByIssue = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = estimatesByIssue.get(row.issueId);
    if (list) list.push(row); else estimatesByIssue.set(row.issueId, [row]);
  }
  const samples: QualitySample[] = [];
  for (const task of finished) {
    const recordedStart = new Date(task.startedAt!).getTime();
    const firstStart = firstStartByIssue.get(task.issueId);
    const cutoff = firstStart != null && firstStart < recordedStart ? firstStart : recordedStart;
    const eligible = (estimatesByIssue.get(task.issueId) ?? []).filter((row) =>
      new Date(row.createdAt).getTime() < cutoff && row.humanLowMinutes != null && row.humanLikelyMinutes != null && row.humanHighMinutes != null);
    const effective = eligible.find((row) => row.source === "manual") ?? eligible.find((row) => row.status === "active");
    if (!effective) continue;
    samples.push({
      humanMinutes: task.humanMinutes, estimateLowMinutes: effective.humanLowMinutes!,
      estimateLikelyMinutes: effective.humanLikelyMinutes!, estimateHighMinutes: effective.humanHighMinutes!,
    });
  }
  return computeEstimateQuality(samples);
}
