import type { TranscriptEntry } from "../adapters";

/** From this many identical failed tool calls on, the run looks stuck. */
export const REPEATED_TOOL_FAILURE_THRESHOLD = 5;

export interface RepeatedToolFailure {
  /** Tool name; the only call detail safe to show the operator. */
  name: string;
  /** Number of identical failed calls (same name, same input). */
  count: number;
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? String(value) : JSON.stringify(String(value));
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return `${value.toString()}n`;
    case "function":
    case "symbol":
      return JSON.stringify(String(value));
    default:
      break;
  }
  const objectValue = value as object;
  if (seen.has(objectValue)) return "\"[circular]\"";
  seen.add(objectValue);
  try {
    if (Array.isArray(objectValue)) {
      return `[${objectValue.map((item) => canonicalizeValue(item, seen)).join(",")}]`;
    }
    if (objectValue instanceof Date) return JSON.stringify(objectValue.toISOString());
    const record = objectValue as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalizeValue(record[key], seen)}`)
      .join(",")}}`;
  } finally {
    seen.delete(objectValue);
  }
}

/** Key-order-independent serialization of a tool call input. */
export function canonicalToolInput(input: unknown): string {
  return canonicalizeValue(input, new WeakSet<object>());
}

const VOLATILE_INPUT_KEYS = new Set(["id", "toolCallId", "toolUseId", "callId", "status", "text"]);

/** Drop per-call ids and status-update fields so retries of one call compare equal. */
function comparableToolInput(name: string, input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (name === "command_execution" && "command" in record) return { command: record.command };
  return Object.fromEntries(Object.entries(record).filter(([key]) => !VOLATILE_INPUT_KEYS.has(key)));
}

/** Merge a streamed tool_call status update into the input captured so far. */
function mergeToolInput(previous: unknown, incoming: unknown): unknown {
  if (incoming === null || incoming === undefined) return previous;
  if (typeof incoming === "string") return incoming.trim().length > 0 ? incoming : previous;
  if (typeof incoming === "object" && !Array.isArray(incoming)) {
    const incomingRecord = incoming as Record<string, unknown>;
    if (Object.keys(incomingRecord).length === 0) return previous;
    const previousRecord =
      typeof previous === "object" && previous !== null && !Array.isArray(previous)
        ? (previous as Record<string, unknown>)
        : null;
    return previousRecord ? { ...previousRecord, ...incomingRecord } : incoming;
  }
  return incoming;
}

/**
 * Find tool calls that were sent again and again with the same name and the
 * same input and every time failed. Calls and results are matched by
 * `toolUseId`; a call without a result, or with a successful result, is never
 * counted. Inputs are compared with sorted object keys, so key order does not
 * matter. Returns only groups at or above `minCount`, largest first. The
 * result carries the tool name and count — never the input or error text.
 */
export function findRepeatedToolFailures(
  entries: readonly TranscriptEntry[],
  minCount: number = REPEATED_TOOL_FAILURE_THRESHOLD,
): RepeatedToolFailure[] {
  const resultIsErrorByToolUseId = new Map<string, boolean>();
  for (const entry of entries) {
    if (entry.kind !== "tool_result") continue;
    const toolUseId = entry.toolUseId?.trim();
    if (!toolUseId) continue;
    resultIsErrorByToolUseId.set(
      toolUseId,
      entry.isError || resultIsErrorByToolUseId.get(toolUseId) === true,
    );
  }

  const callsByToolUseId = new Map<string, { name: string; input: unknown }>();
  for (const entry of entries) {
    if (entry.kind !== "tool_call") continue;
    const toolUseId = entry.toolUseId?.trim();
    if (!toolUseId) continue;
    const previous = callsByToolUseId.get(toolUseId);
    callsByToolUseId.set(toolUseId, {
      name: entry.name,
      input: previous ? mergeToolInput(previous.input, entry.input) : entry.input,
    });
  }

  const counts = new Map<string, { name: string; count: number }>();
  for (const [toolUseId, call] of callsByToolUseId) {
    if (resultIsErrorByToolUseId.get(toolUseId) !== true) continue;
    const key = `${call.name}\u0000${canonicalToolInput(comparableToolInput(call.name, call.input))}`;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { name: call.name, count: 1 });
  }

  return [...counts.values()]
    .filter((failure) => failure.count >= minCount)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
