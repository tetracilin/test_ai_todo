import type { TranscriptEntry } from "../types";

type Field = "string" | "number" | "boolean" | "stringArray";

// Required fields per entry kind. An entry that lacks one of them would break
// the run view (for example `result.costUsd.toFixed`), so it renders as text.
const REQUIRED_FIELDS: Record<string, Record<string, Field>> = {
  assistant: { text: "string" },
  thinking: { text: "string" },
  user: { text: "string" },
  tool_call: { name: "string" },
  tool_result: { toolUseId: "string", content: "string", isError: "boolean" },
  init: { model: "string", sessionId: "string" },
  result: {
    text: "string",
    inputTokens: "number",
    outputTokens: "number",
    cachedTokens: "number",
    costUsd: "number",
    subtype: "string",
    isError: "boolean",
    errors: "stringArray",
  },
  stderr: { text: "string" },
  system: { text: "string" },
  stdout: { text: "string" },
  diff: { changeType: "string", text: "string" },
};

function hasField(value: unknown, type: Field): boolean {
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "stringArray") return Array.isArray(value) && value.every((item) => typeof item === "string");
  return typeof value === type;
}

function isValidEntry(parsed: unknown): parsed is TranscriptEntry {
  if (!parsed || typeof parsed !== "object") return false;
  const record = parsed as Record<string, unknown>;
  if (typeof record.kind !== "string") return false;
  const required = REQUIRED_FIELDS[record.kind];
  if (!required) return false;
  return Object.entries(required).every(([field, type]) => hasField(record[field], type));
}

/**
 * Imported runs store one TranscriptEntry JSON object per log line. A line that
 * is not a complete valid entry renders as plain stdout text.
 */
export function parseFactoryImportStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const trimmed = line.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isValidEntry(parsed)) {
        const entry = parsed as TranscriptEntry;
        return [typeof entry.ts === "string" && entry.ts ? entry : ({ ...entry, ts } as TranscriptEntry)];
      }
    } catch {
      // fall through to plain text
    }
  }
  return [{ kind: "stdout", ts, text: line }];
}
