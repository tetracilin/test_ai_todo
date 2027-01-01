import { describe, expect, it } from "vitest";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import {
  DEFAULT_JUDGE_TIMEOUT_MS,
  WATCHDOG_JUDGE_ACTIONS,
  buildJudgeInput,
  parseJudgeOutput,
  runJudge,
  type JudgeFailure,
  type JudgeInputDraft,
  type JudgeResult,
  type WatchdogJudge,
} from "../services/watchdog-judge.js";

const SOURCE = "approval wait on the watched task";
const REASON = "the task waits on an approval that no one answered";

function failureOf(result: JudgeResult): string {
  expect("failure" in result).toBe(true);
  return (result as JudgeFailure).failure;
}

function validOutput(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ action: "decide", confidence: 0.6, source: SOURCE, reason: REASON, ...overrides });
}

describe("watchdog judge output parser", () => {
  it("accepts every action from the fixed list and the confidence bounds", () => {
    expect([...WATCHDOG_JUDGE_ACTIONS]).toEqual(["decide", "commit_wip", "correct_worker", "close", "force_close_partial"]);
    for (const action of WATCHDOG_JUDGE_ACTIONS) {
      expect(parseJudgeOutput(validOutput({ action }))).toEqual({ action, confidence: 0.6, source: SOURCE, reason: REASON });
    }
    expect(parseJudgeOutput(validOutput({ confidence: 0 }))).toMatchObject({ confidence: 0 });
    expect(parseJudgeOutput(validOutput({ confidence: 1 }))).toMatchObject({ confidence: 1 });
    expect(parseJudgeOutput(validOutput({ source: ` ${SOURCE} ` }))).toMatchObject({ source: SOURCE });
  });

  it("rejects a missing action, reason or source", () => {
    expect(parseJudgeOutput(validOutput().replace('"decide",', ""))).toHaveProperty("failure");
    expect(failureOf(parseJudgeOutput(validOutput({ action: undefined })))).toContain("action");
    expect(failureOf(parseJudgeOutput(validOutput({ reason: "" })))).toContain("reason");
    expect(failureOf(parseJudgeOutput(validOutput({ source: "   " })))).toContain("source");
  });

  it("rejects an action outside the fixed list", () => {
    for (const action of ["reassign_task", "delete_issue", "force_close", "decide "]) {
      expect(failureOf(parseJudgeOutput(validOutput({ action })))).toContain("action");
    }
  });

  it("rejects a confidence outside 0 to 1", () => {
    for (const confidence of [1.01, 2, -0.01, "high", null]) {
      expect(failureOf(parseJudgeOutput(validOutput({ confidence })))).toContain("confidence");
    }
  });

  it("turns text that is not JSON into a failure and never throws", () => {
    for (const raw of ["the task looks stuck, close it", "```json\n{\"action\":\"close\"}\n```", "{ not json", ""]) {
      expect(failureOf(parseJudgeOutput(raw))).toContain("JSON");
    }
    expect(failureOf(parseJudgeOutput(null))).toContain("not text");
    expect(failureOf(parseJudgeOutput({ action: "close" }))).toContain("not text");
  });
});

const OPENAI_SHAPED_SENTINEL = `sk-${"FakeSentinelValue0000123"}`;
const GITHUB_SHAPED_SENTINEL = `ghp_${"FakeSentinelToken0000000000"}`;
const ENV_SENTINEL = "value-3f9a1c7d";

function draft(overrides: Partial<JudgeInputDraft> = {}): JudgeInputDraft {
  return {
    watchdogId: "watchdog-1",
    watchedIssue: { id: "issue-1", identifier: "T3-1", title: "Build the exporter", status: "in_progress" },
    stopFingerprint: "fingerprint-1",
    stoppedLeaves: [
      { id: "issue-2", identifier: "T3-2", title: "Add CSV output", status: "blocked", summary: "Waiting on review" },
    ],
    notes: [{ text: "worker stopped after two attempts" }],
    environment: { NODE_ENV: "test", SOME_API_KEY: ENV_SENTINEL },
    ...overrides,
  };
}

describe("watchdog judge input", () => {
  it("removes API keys, bearer tokens and env values from the returned input", () => {
    const bearerSentinel = "fake-bearer-sentinel-0001";
    const bareBearerSentinel = "fake-bare-bearer-sentinel-0002";
    const raw: JudgeInputDraft = draft({
      watchedIssue: {
        id: "issue-1", identifier: "T3-1", title: `Deploy with ${OPENAI_SHAPED_SENTINEL}`, status: "in_progress",
      },
      stoppedLeaves: [{
        id: "issue-2", identifier: "T3-2", title: "Add CSV output", status: "blocked",
        summary: `Authorization: Bearer ${bearerSentinel}`,
      }],
      notes: [
        { text: `leaked ${GITHUB_SHAPED_SENTINEL} and env ${ENV_SENTINEL}` },
        { text: `token: Bearer ${bareBearerSentinel}` },
      ],
    });

    const input = buildJudgeInput(raw);
    const serialized = JSON.stringify(input);

    for (const sentinel of [
      OPENAI_SHAPED_SENTINEL, GITHUB_SHAPED_SENTINEL, ENV_SENTINEL, bearerSentinel, bareBearerSentinel,
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
    expect(serialized).toContain(REDACTED_EVENT_VALUE);
    expect(input.environment).toEqual({ NODE_ENV: REDACTED_EVENT_VALUE, SOME_API_KEY: REDACTED_EVENT_VALUE });
    // The caller's draft is left as it was.
    expect(raw.watchedIssue.title).toContain(OPENAI_SHAPED_SENTINEL);
  });

  it("removes short secret-named env values and short bearer tokens without mangling words", () => {
    const input = buildJudgeInput(draft({
      environment: { NODE_ENV: "test", PIN: "739", SHORT_TOKEN: "ab1" },
      notes: [{ text: "PIN 739 and Bearer ab1 leaked" }, { text: "a 7390 build, the latest test run" }],
    }));
    expect(input.notes[0]).not.toContain("739");
    expect(input.notes[0]).not.toContain("ab1");
    expect(input.notes[1]).toBe("a 7390 build, the latest test run");
    expect(input.environment).toEqual({ NODE_ENV: REDACTED_EVENT_VALUE, PIN: REDACTED_EVENT_VALUE, SHORT_TOKEN: REDACTED_EVENT_VALUE });
  });

  it("drops content marked confidential and keeps the rest", () => {
    const input = buildJudgeInput(draft({
      watchedIssue: {
        id: "issue-1", identifier: "T3-1", title: "Private roadmap for a customer", status: "blocked",
        summary: "Confidential budget note", confidential: true,
      },
      stoppedLeaves: [
        { id: "issue-2", identifier: "T3-2", title: "Add CSV output", status: "blocked" },
        { id: "issue-3", identifier: "T3-3", title: "Private customer list", status: "blocked", confidential: true },
      ],
      notes: [{ text: "public note" }, { text: "private plan", confidential: true }],
    }));

    const serialized = JSON.stringify(input);
    for (const hidden of [
      "Private roadmap for a customer", "Confidential budget note", "Private customer list", "private plan", '"confidential":',
    ]) {
      expect(serialized).not.toContain(hidden);
    }
    expect(input.watchedIssue).toEqual({
      id: "issue-1", identifier: "T3-1", title: "[confidential]", status: "blocked",
    });
    expect(input.stoppedLeaves.map((leaf) => leaf.identifier)).toEqual(["T3-2"]);
    expect(input.notes).toEqual(["public note"]);
    expect(input.stopFingerprint).toBe("fingerprint-1");
  });
});

describe("watchdog judge runner", () => {
  const input = buildJudgeInput(draft());
  const expected: JudgeResult = {
    action: "correct_worker", confidence: 0.4, source: "stopped leaf status", reason: "the leaf stopped without a summary",
  };

  it("returns the judge result unchanged and passes the input through", async () => {
    let seen: unknown;
    const judge: WatchdogJudge = {
      judge: async (judgeInput) => {
        seen = judgeInput;
        return expected;
      },
    };
    await expect(runJudge(judge, input)).resolves.toEqual(expected);
    expect(seen).toBe(input);
  });

  it("turns a judge that throws or rejects into a failure", async () => {
    const rejecting: WatchdogJudge = {
      judge: async () => {
        throw new Error("model unavailable");
      },
    };
    expect(failureOf(await runJudge(rejecting, input))).toContain("judge failed: model unavailable");

    const throwing: WatchdogJudge = {
      judge: () => {
        throw new Error("bad request shape");
      },
    };
    expect(failureOf(await runJudge(throwing, input))).toContain("judge failed: bad request shape");
  });

  it("turns a judge that does not settle within the time limit into a failure", async () => {
    expect(DEFAULT_JUDGE_TIMEOUT_MS).toBe(30_000);

    const hanging: WatchdogJudge = { judge: () => new Promise<JudgeResult>(() => {}) };
    expect(failureOf(await runJudge(hanging, input, { timeoutMs: 10 }))).toBe("judge timed out after 10ms");

    const slow: WatchdogJudge = {
      judge: () => new Promise<JudgeResult>((resolve) => setTimeout(() => resolve(expected), 60)),
    };
    expect(failureOf(await runJudge(slow, input, { timeoutMs: 5 }))).toContain("timed out");
  });
});
