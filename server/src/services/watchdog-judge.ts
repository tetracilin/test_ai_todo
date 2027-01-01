import { z } from "zod";
import { REDACTED_EVENT_VALUE, redactSensitiveText } from "../redaction.js";

// PC-013 judge seam: one replaceable judge turns a stuck task snapshot into a checked
// suggestion, or into a clear failure, and no secret can reach the judge input. Nothing
// here acts on a task, and nothing calls this module yet.

export const WATCHDOG_JUDGE_ACTIONS = [
  "decide",
  "commit_wip",
  "correct_worker",
  "close",
  "force_close_partial",
] as const;

export type WatchdogJudgeAction = (typeof WATCHDOG_JUDGE_ACTIONS)[number];

export type JudgeSuccess = {
  action: WatchdogJudgeAction;
  confidence: number;
  source: string;
  reason: string;
};
export type JudgeFailure = { failure: string };
export type JudgeResult = JudgeSuccess | JudgeFailure;

export interface WatchdogJudge {
  judge(input: JudgeInput): Promise<JudgeResult>;
}

export interface JudgeIssue {
  id: string;
  identifier: string;
  title: string;
  status: string;
  summary?: string | null;
}

export interface JudgeIssueSnapshot extends JudgeIssue {
  confidential?: boolean;
}

/** The raw caller-built snapshot. Text fields are untrusted and may hold secrets. */
export interface JudgeInputDraft {
  watchdogId: string;
  watchedIssue: JudgeIssueSnapshot;
  stopFingerprint: string;
  stoppedLeaves?: JudgeIssueSnapshot[];
  notes?: Array<{ text: string; confidential?: boolean }>;
  environment?: Record<string, string | null | undefined>;
}

/** The scrubbed snapshot handed to a judge: no confidential content, no secret value. */
export interface JudgeInput {
  watchdogId: string;
  watchedIssue: JudgeIssue;
  stopFingerprint: string;
  stoppedLeaves: JudgeIssue[];
  notes: string[];
  environment: Record<string, string>;
}

const CONFIDENTIAL_TITLE = "[confidential]";
// Bare `Bearer <token>` and env values pasted into text are not caught by redactSensitiveText.
// Secret-named env keys are scrubbed at any length; other env entries only when long, so
// NODE_ENV=test does not mangle ordinary words; short values match on word boundaries.
const BARE_BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const SECRET_ENV_KEY_RE = /(key|token|secret|pass|pin|credential|auth|signature|private)/i;
const MIN_OPAQUE_ENV_VALUE_LENGTH = 8;
const SHORT_SECRET_VALUE_LENGTH = 4;

const judgeOutputSchema = z.object({
  action: z.enum(WATCHDOG_JUDGE_ACTIONS),
  confidence: z.number().min(0).max(1),
  source: z.string().trim().min(1),
  reason: z.string().trim().min(1),
});

/** Validate a judge's raw answer. Never throws: a bad answer becomes `{ failure }`. */
export function parseJudgeOutput(raw: unknown): JudgeResult {
  if (typeof raw !== "string") return { failure: "judge output is not text" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { failure: "judge output is not valid JSON" };
  }
  const result = judgeOutputSchema.safeParse(parsed);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join(".") || "output"}: ${issue.message}`)
      .join("; ");
    return { failure: `judge output is invalid: ${detail}` };
  }
  const { action, confidence, source, reason } = result.data;
  return { action, confidence, source, reason };
}

function scrubSecrets(text: string, environment: JudgeInputDraft["environment"]): string {
  let out = text.replace(BARE_BEARER_TOKEN_RE, `Bearer ${REDACTED_EVENT_VALUE}`);
  const values: string[] = [];
  for (const [key, value] of Object.entries(environment ?? {})) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    const wanted = SECRET_ENV_KEY_RE.test(key) ? trimmed.length > 0 : trimmed.length >= MIN_OPAQUE_ENV_VALUE_LENGTH;
    if (wanted) values.push(trimmed);
  }
  // Longest first, so a value that contains another is replaced whole.
  for (const value of Array.from(new Set(values)).sort((a, b) => b.length - a.length)) {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = value.length < SHORT_SECRET_VALUE_LENGTH
      ? new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "g")
      : new RegExp(escaped, "g");
    out = out.replace(pattern, REDACTED_EVENT_VALUE);
  }
  return redactSensitiveText(out);
}

function encodeIssue(issue: JudgeIssueSnapshot, encode: (text: string) => string): JudgeIssue {
  const sanitized: JudgeIssue = {
    id: issue.id,
    identifier: issue.identifier,
    title: encode(issue.title),
    status: issue.status,
  };
  if (typeof issue.summary === "string" && issue.summary.length > 0) {
    sanitized.summary = encode(issue.summary);
  }
  return sanitized;
}

/**
 * Turn a raw snapshot into the scrubbed judge input. Env values are removed (names stay),
 * secret-shaped strings become the redaction marker, and confidential content contributes
 * nothing. The draft is not mutated.
 */
export function buildJudgeInput(draft: JudgeInputDraft): JudgeInput {
  const encode = (text: string) => scrubSecrets(text, draft.environment);
  const watchedIssue: JudgeIssue = draft.watchedIssue.confidential
    ? {
        id: draft.watchedIssue.id,
        identifier: draft.watchedIssue.identifier,
        title: CONFIDENTIAL_TITLE,
        status: draft.watchedIssue.status,
      }
    : encodeIssue(draft.watchedIssue, encode);
  const stoppedLeaves = (draft.stoppedLeaves ?? [])
    .filter((leaf) => !leaf.confidential)
    .map((leaf) => encodeIssue(leaf, encode));
  const notes = (draft.notes ?? []).filter((note) => !note.confidential).map((note) => encode(note.text));
  const environment: Record<string, string> = {};
  for (const key of Object.keys(draft.environment ?? {})) environment[key] = REDACTED_EVENT_VALUE;
  return {
    watchdogId: draft.watchdogId,
    watchedIssue,
    stopFingerprint: draft.stopFingerprint,
    stoppedLeaves,
    notes,
    environment,
  };
}

export const DEFAULT_JUDGE_TIMEOUT_MS = 30_000;

function failureMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "unknown error";
}

/** Ask a judge once. Always resolves to a JudgeResult; throw, rejection and timeout fail. */
export async function runJudge(
  judge: WatchdogJudge,
  input: JudgeInput,
  opts: { timeoutMs?: number } = {},
): Promise<JudgeResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<JudgeResult>((resolve) => {
    timer = setTimeout(() => resolve({ failure: `judge timed out after ${timeoutMs}ms` }), timeoutMs);
  });
  const judged = Promise.resolve()
    .then(() => judge.judge(input))
    .then(
      (result): JudgeResult => result,
      (error): JudgeResult => ({ failure: `judge failed: ${failureMessage(error)}` }),
    );
  try {
    return await Promise.race([judged, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
