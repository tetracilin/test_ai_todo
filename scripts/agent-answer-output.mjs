#!/usr/bin/env node
/**
 * agent-answer-output.mjs
 *
 * Carries a model's structured answer from one workflow job to the next.
 *
 * GitHub drops a whole job output when any part of it looks like a credential
 * ("Skip output 'result' since it may contain secret"). A review that only talks
 * about credentials was lost that way: the gate saw no answer, reported "reviewer
 * unavailable" and retried until the daily cap. GitHub's check stays on. This script
 * masks credential shapes before the hand-over and sends the verdict separately,
 * so an answer that GitHub still hides stops at the owner instead of looping.
 *
 * CLI:
 *   ANSWER=<json> node scripts/agent-answer-output.mjs pack
 *     prints `result=<json>` and, when the answer has a verdict, `verdict=<verdict>`
 *     for $GITHUB_OUTPUT. Prints nothing when there is no JSON object.
 *   REVIEW_RESULT=<json> REVIEW_VERDICT=<verdict> node scripts/agent-answer-output.mjs unpack-review
 *     prints the review, a NEEDS_HUMAN review when only the verdict arrived, or null.
 */

import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const MASK = "[masked]";
const VERDICTS = new Set(["PASS", "FAIL", "NEEDS_HUMAN"]);

const RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{10,}/g, MASK],
  [/\bAKIA[A-Z0-9]{12,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g, MASK],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"'`]+@/gi, `$1${MASK}@`],
  [/(password|passwd|pwd)\s*=+\s*[^\s"'`,;)]+/gi, `$1 ${MASK}`],
  // Prose such as "<scheme> masking" keeps its words; the hyphen alone breaks the shape.
  [/\b(bearer)\s+([A-Za-z]{1,16})(?![A-Za-z0-9_~+/=-]|\.[A-Za-z0-9])/gi, "$1-$2"],
  [/\b(bearer)\s+[^\s"'`]+/gi, `$1-${MASK}`],
];

export function maskText(text) {
  return RULES.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text);
}

export function maskAnswer(value) {
  if (typeof value === "string") return maskText(value);
  if (Array.isArray(value)) return value.map(maskAnswer);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, maskAnswer(entry)]));
  }
  return value;
}

function parseObject(text) {
  try {
    const value = JSON.parse(text || "null");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function pack(text) {
  const answer = parseObject(text);
  if (!answer) return "";
  // JSON.stringify escapes line breaks, so the answer cannot add an output of its own.
  const lines = [`result=${JSON.stringify(maskAnswer(answer))}`];
  if (VERDICTS.has(answer.verdict)) lines.push(`verdict=${answer.verdict}`);
  return `${lines.join("\n")}\n`;
}

export function unpackReview(resultText, verdict) {
  const review = parseObject(resultText);
  if (review) return review;
  if (!VERDICTS.has(verdict)) return null;
  // Never merge and never retry on a verdict whose reasons nobody can read here.
  return {
    verdict: "NEEDS_HUMAN",
    risk: "high",
    summary: `The reviewer answered ${verdict}, but GitHub hid the text because it looks like it contains a credential.`,
    user_impact: "",
    what_could_go_wrong: "",
    acceptance: [],
    findings: [
      {
        severity: "blocking",
        title: "The text of this review is hidden",
        detail: `The reviewer's verdict was ${verdict}. Read the answer in the log of the review job, linked from the agent-review status, and decide.`,
      },
    ],
  };
}

function isMainModule() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const command = process.argv[2];
  if (command === "pack") {
    process.stdout.write(pack(process.env.ANSWER));
  } else if (command === "unpack-review") {
    process.stdout.write(`${JSON.stringify(unpackReview(process.env.REVIEW_RESULT, process.env.REVIEW_VERDICT))}\n`);
  } else {
    console.error("usage: agent-answer-output.mjs pack | unpack-review");
    process.exit(2);
  }
}
