import { and, desc, eq, gt, inArray, isNotNull, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueEffortActuals, issueEstimates, issues } from "@paperclipai/db";
import { costService } from "./costs.js";
import { visibleIssueCondition } from "./issue-visibility.js";

export type EstimatorDestination = "local" | "existing_provider" | "new_third_party";
export type SimilarGroup = "assignee_project" | "assignee" | "project" | "company";
export type EstimateConfidence = "low" | "medium";

export const MIN_SIMILAR_TASKS = 5;
export const WIDE_RANGE_SIMILAR_TASKS = 10;
export const MAX_SIMILAR_TASKS = 50;

export interface EstimatorIssue {
  id: string; projectId: string | null; assigneeAgentId: string | null;
  assigneeUserId: string | null; status: string;
}
export interface EstimatorSourceIssue extends EstimatorIssue { companyId: string; parentId: string | null; }
export interface EstimatorInput {
  companyId: string;
  issue: EstimatorIssue;
  /** Returns false for a candidate task the actor may not see; such tasks never count. */
  canRead?: (issue: EstimatorSourceIssue) => Promise<boolean>;
}
export interface EstimateResult {
  provider: string; destination: EstimatorDestination;
  humanLowMinutes: number | null; humanLikelyMinutes: number | null; humanHighMinutes: number | null;
  agentLowMinutes: number | null; agentHighMinutes: number | null;
  clarity: number | null; confidence: EstimateConfidence | null;
  reasons: string[]; openQuestions: string[]; sampleSize: number; group: SimilarGroup | null;
}
/** One estimator interface; the history provider is the first and runs locally. */
export interface EstimateProvider {
  readonly name: string; readonly destination: EstimatorDestination;
  estimate(input: EstimatorInput, signal?: AbortSignal): Promise<EstimateResult>;
}
export interface SimilarSample {
  projectId: string | null; assigneeAgentId: string | null;
  assigneeUserId: string | null; humanMinutes: number;
}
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
  if (samples.length < WIDE_RANGE_SIMILAR_TASKS) {
    return { low: likely, likely, high: likely, confidence: "low" as const };
  }
  const low = Math.min(likely, Math.max(1, Math.round(percentile(samples, 0.2))));
  const high = Math.max(likely, Math.round(percentile(samples, 0.8)));
  return { low, likely, high, confidence: high - low <= 0.5 * likely ? ("medium" as const) : ("low" as const) };
}

export function insufficientHistoryReason(sampleSize: number): string {
  return `Not enough history (${sampleSize} tasks)`;
}

/** First group with enough samples wins; otherwise the widest count explains what is missing. */
export function selectSimilarGroup<T extends SimilarSample>(issue: EstimatorIssue, samples: T[]) {
  const hasAssignee = issue.assigneeAgentId != null || issue.assigneeUserId != null;
  const sameAssignee = (sample: SimilarSample) =>
    issue.assigneeAgentId
      ? sample.assigneeAgentId === issue.assigneeAgentId
      : issue.assigneeUserId != null && sample.assigneeUserId === issue.assigneeUserId;
  const matches: Record<SimilarGroup, (sample: T) => boolean> = {
    assignee_project: (sample) => sameAssignee(sample) && issue.projectId != null && sample.projectId === issue.projectId,
    assignee: sameAssignee,
    project: (sample) => issue.projectId != null && sample.projectId === issue.projectId,
    company: () => true,
  };
  const order: SimilarGroup[] = [
    ...(hasAssignee && issue.projectId != null ? (["assignee_project"] as SimilarGroup[]) : []),
    ...(hasAssignee ? (["assignee"] as SimilarGroup[]) : []),
    ...(issue.projectId != null ? (["project"] as SimilarGroup[]) : []),
    "company",
  ];
  let companyCount = 0;
  for (const group of order) {
    const matched = samples.filter(matches[group]);
    if (group === "company") companyCount = matched.length;
    if (matched.length >= MIN_SIMILAR_TASKS) {
      const kept = matched.slice(0, MAX_SIMILAR_TASKS);
      return { group, samples: kept, sampleSize: kept.length };
    }
  }
  return { group: null as SimilarGroup | null, samples: [] as T[], sampleSize: companyCount };
}

const GROUP_LABELS: Record<SimilarGroup, string> = {
  assignee_project: "same assignee and project", assignee: "same assignee",
  project: "same project", company: "company",
};

const EMPTY_RESULT: Omit<EstimateResult, "reasons" | "sampleSize"> = {
  provider: "history", destination: "local",
  humanLowMinutes: null, humanLikelyMinutes: null, humanHighMinutes: null,
  agentLowMinutes: null, agentHighMinutes: null, clarity: null, confidence: null,
  openQuestions: [], group: null,
};

export function historyEstimateProvider(db: Db): EstimateProvider {
  const costs = costService(db);
  return {
    name: "history",
    destination: "local",
    async estimate(input: EstimatorInput, signal?: AbortSignal): Promise<EstimateResult> {
      const rows = await db
        .select({
          id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId,
          assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
          status: issues.status, humanMinutes: issueEffortActuals.humanMinutes,
        })
        .from(issues)
        .innerJoin(issueEffortActuals, and(eq(issueEffortActuals.companyId, issues.companyId), eq(issueEffortActuals.issueId, issues.id)))
        .where(and(
          eq(issues.companyId, input.companyId), eq(issues.status, "done"), ne(issues.id, input.issue.id),
          visibleIssueCondition(), gt(issueEffortActuals.humanMinutes, 0),
        ))
        .orderBy(desc(issues.completedAt), desc(issues.id))
        .limit(200);

      const visible: typeof rows = [];
      for (const row of rows) {
        if (signal?.aborted) throw new Error("Estimate cancelled");
        if (!input.canRead || (await input.canRead(row))) visible.push(row);
      }
      const selection = selectSimilarGroup(input.issue, visible);
      const human = summarizeMinutes(selection.samples.map((sample) => sample.humanMinutes));
      if (!human) {
        return { ...EMPTY_RESULT, reasons: [insufficientHistoryReason(selection.sampleSize)], sampleSize: selection.sampleSize };
      }
      const agentMinutes: number[] = [];
      for (const sample of selection.samples) {
        if (signal?.aborted) throw new Error("Estimate cancelled");
        const minutes = Math.round((await costs.issueTreeSummary(input.companyId, sample.id)).runtimeMs / 60_000);
        if (minutes > 0) agentMinutes.push(minutes);
      }
      const agent = summarizeMinutes(agentMinutes);
      return {
        ...EMPTY_RESULT,
        humanLowMinutes: human.low, humanLikelyMinutes: human.likely, humanHighMinutes: human.high,
        agentLowMinutes: agent?.low ?? null, agentHighMinutes: agent?.high ?? null,
        confidence: human.confidence,
        reasons: [`Based on ${selection.sampleSize} similar finished tasks (${GROUP_LABELS[selection.group!]})`],
        sampleSize: selection.sampleSize, group: selection.group,
      };
    },
  };
}

export interface QualitySample {
  humanMinutes: number; estimateLowMinutes: number;
  estimateLikelyMinutes: number; estimateHighMinutes: number;
}

export function computeEstimateQuality(samples: QualitySample[]) {
  if (samples.length === 0) return { error: null, coverage: null, sampleSize: 0 };
  const ratios = samples.map((sample) =>
    Math.max(sample.estimateLikelyMinutes / sample.humanMinutes, sample.humanMinutes / sample.estimateLikelyMinutes));
  const inside = samples.filter((sample) =>
    sample.humanMinutes >= sample.estimateLowMinutes && sample.humanMinutes <= sample.estimateHighMinutes).length;
  return {
    error: Number(median(ratios).toFixed(2)),
    coverage: Number((inside / samples.length).toFixed(4)),
    sampleSize: samples.length,
  };
}

/** Quality over finished tasks that had an estimate saved before their work started. */
export async function estimateQuality(db: Db, companyId: string) {
  const finished = await db
    .select({ issueId: issues.id, humanMinutes: issueEffortActuals.humanMinutes, startedAt: issues.startedAt })
    .from(issues)
    .innerJoin(issueEffortActuals, and(eq(issueEffortActuals.companyId, issues.companyId), eq(issueEffortActuals.issueId, issues.id)))
    .where(and(
      eq(issues.companyId, companyId), eq(issues.status, "done"), visibleIssueCondition(),
      isNotNull(issues.startedAt), gt(issueEffortActuals.humanMinutes, 0),
    ));
  if (finished.length === 0) return computeEstimateQuality([]);
  const rows = await db.select().from(issueEstimates)
    .where(and(eq(issueEstimates.companyId, companyId), inArray(issueEstimates.issueId, finished.map((task) => task.issueId))))
    .orderBy(desc(issueEstimates.createdAt), desc(issueEstimates.id));
  const samples: QualitySample[] = [];
  for (const task of finished) {
    const startedAt = new Date(task.startedAt!).getTime();
    const eligible = rows.filter((row) =>
      row.issueId === task.issueId && new Date(row.createdAt).getTime() < startedAt &&
      row.humanLowMinutes != null && row.humanLikelyMinutes != null && row.humanHighMinutes != null);
    const effective = eligible.find((row) => row.source === "manual") ?? eligible.find((row) => row.status === "active");
    if (!effective) continue;
    samples.push({
      humanMinutes: task.humanMinutes, estimateLowMinutes: effective.humanLowMinutes!,
      estimateLikelyMinutes: effective.humanLikelyMinutes!, estimateHighMinutes: effective.humanHighMinutes!,
    });
  }
  return computeEstimateQuality(samples);
}
