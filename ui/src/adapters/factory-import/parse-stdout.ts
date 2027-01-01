import type { TranscriptEntry } from "../types";

const ENTRY_KINDS = new Set([
  "assistant",
  "thinking",
  "user",
  "tool_call",
  "tool_result",
  "init",
  "result",
  "stderr",
  "system",
  "stdout",
  "diff",
]);

/**
 * Imported runs store one TranscriptEntry JSON object per log line. A line that
 * is not a valid entry renders as plain stdout text.
 */
export function parseFactoryImportStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const trimmed = line.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { kind?: unknown }).kind === "string" &&
        ENTRY_KINDS.has((parsed as { kind: string }).kind)
      ) {
        const entry = parsed as TranscriptEntry;
        return [typeof entry.ts === "string" && entry.ts ? entry : ({ ...entry, ts } as TranscriptEntry)];
      }
    } catch {
      // fall through to plain text
    }
  }
  return [{ kind: "stdout", ts, text: line }];
}
