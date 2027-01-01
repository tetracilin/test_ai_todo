import { describe, expect, it } from "vitest";
import {
  computeEstimateQuality, insufficientHistoryReason, MAX_SIMILAR_TASKS, median, percentile,
  selectSimilarGroup, summarizeMinutes, type EstimatorIssue, type SimilarSample,
} from "../services/task-estimator.js";

const issue = (patch: Partial<EstimatorIssue> = {}): EstimatorIssue =>
  ({ id: "target", projectId: "p1", assigneeAgentId: "a1", assigneeUserId: null, status: "in_progress", ...patch });
const sample = (patch: Partial<SimilarSample> = {}): SimilarSample =>
  ({ projectId: "p1", assigneeAgentId: "a1", assigneeUserId: null, humanMinutes: 60, ...patch });
const repeat = (count: number, patch: Partial<SimilarSample> = {}) =>
  Array.from({ length: count }, (_, index) => sample({ ...patch, humanMinutes: (index + 1) * 60 }));
const hours = [60, 120, 180, 240, 300, 360, 420, 480, 540, 600];

describe("task estimator statistics", () => {
  it("reports not enough history below 5 finished tasks", () => {
    expect(summarizeMinutes(hours.slice(0, 4))).toBeNull();
    expect(summarizeMinutes([60, 0, 120, 180, 240])).toBeNull();
    expect(insufficientHistoryReason(4)).toBe("Not enough history (4 tasks)");
  });

  it("returns the median with low confidence for 5 to 9 tasks", () => {
    expect(summarizeMinutes(hours.slice(0, 5))).toEqual({ low: 180, likely: 180, high: 180, confidence: "low" });
    expect(summarizeMinutes(hours.slice(0, 9))).toEqual({ low: 300, likely: 300, high: 300, confidence: "low" });
  });

  it("returns the 20th to 80th percentile for 10 or more tasks", () => {
    expect(median(hours)).toBe(330);
    expect(percentile(hours, 0.2)).toBe(168);
    expect(percentile(hours, 0.8)).toBe(492);
    expect(summarizeMinutes(hours)).toEqual({ low: 168, likely: 330, high: 492, confidence: "low" });
    expect(summarizeMinutes(Array.from({ length: 10 }, () => 240))).toEqual({ low: 240, likely: 240, high: 240, confidence: "medium" });
  });
});

describe("task estimator similar groups", () => {
  it("uses the first group with at least 5 tasks and skips a dimension the task lacks", () => {
    expect(selectSimilarGroup(issue(), repeat(5))).toMatchObject({ group: "assignee_project", sampleSize: 5 });
    expect(selectSimilarGroup(issue(), [...repeat(4), ...repeat(5, { projectId: "p2" })])).toMatchObject({ group: "assignee", sampleSize: 9 });
    expect(selectSimilarGroup(issue(), repeat(5, { assigneeAgentId: "a2" }))).toMatchObject({ group: "project", sampleSize: 5 });
    expect(selectSimilarGroup(issue({ projectId: null }), repeat(5, { projectId: "p2" }))).toMatchObject({ group: "assignee", sampleSize: 5 });
    expect(selectSimilarGroup(issue({ projectId: null, assigneeAgentId: null }), repeat(5, { assigneeAgentId: "a2", projectId: "p2" })))
      .toMatchObject({ group: "company", sampleSize: 5 });
    expect(selectSimilarGroup(issue({ assigneeAgentId: null, assigneeUserId: "u1" }), repeat(5, { assigneeAgentId: null, assigneeUserId: "u1" })))
      .toMatchObject({ group: "assignee_project", sampleSize: 5 });
  });

  it("reports the company count when no group has enough tasks and caps the sample at 50", () => {
    expect(selectSimilarGroup(issue(), [...repeat(2), ...repeat(2, { assigneeAgentId: "a2" })])).toEqual({ group: null, samples: [], sampleSize: 4 });
    const picked = selectSimilarGroup(issue(), Array.from({ length: 60 }, (_, index) => sample({ humanMinutes: (index + 1) * 10 })));
    expect(picked.sampleSize).toBe(MAX_SIMILAR_TASKS);
    expect(picked.samples).toHaveLength(MAX_SIMILAR_TASKS);
  });
});

describe("task estimator quality", () => {
  it("returns the median ratio either way, the coverage share and the sample size", () => {
    expect(computeEstimateQuality([])).toEqual({ error: null, coverage: null, sampleSize: 0 });
    const quality = computeEstimateQuality([
      { humanMinutes: 100, estimateLowMinutes: 50, estimateLikelyMinutes: 60, estimateHighMinutes: 70 },
      { humanMinutes: 200, estimateLowMinutes: 180, estimateLikelyMinutes: 200, estimateHighMinutes: 240 },
    ]);
    expect(quality.error).toBeCloseTo(1.33, 2);
    expect(quality.coverage).toBe(0.5);
    expect(quality.sampleSize).toBe(2);
  });
});
