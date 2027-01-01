import type { TranscriptEntry } from "../adapters";

/** From this many identical failed tool calls on, the run looks stuck. */
export const REPEATED_TOOL_FAILURE_THRESHOLD = 5;

export interface RepeatedToolFailure {
  /** Tool name; the only call detail safe to show the operator. */
  name: string;
  /** Number of identical failed calls (same name, same input). */
  count: number;
}

export interface RepeatedToolFailureOptions {
  /** From this many identical failed calls on, report the tool. */
  minCount?: number;
  /**
   * Adapter type of the run. Its ACP parser folds the status-update `status`
   * and `text` fields into the tool call input; they are ignored only for
   * entries that parser produced (its result carries `toolName`). Real
   * arguments named `id`, `text` or `status` still make two calls different.
   */
  adapterType?: string;
}

/** Adapters whose UI parser delegates `acpx.*` lines to the shared ACP parser. */
const ACP_PARSER_ADAPTERS = new Set(["claude_local", "codex_local", "kimi_local"]);

/** Key-order-independent serialization of a tool call input. */
export function canonicalToolInput(input: unknown): string {
  const sorted = (_key: string, value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  };
  return JSON.stringify(input, sorted) ?? "undefined";
}

/**
 * Drop input fields a parser adds next to the real arguments — only where that
 * parser adds them, so genuine arguments named `id`, `status` or `text` count.
 */
function comparableToolInput(name: string, input: unknown, fromAcpParser: boolean): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  // Codex parser: command_execution input is { id, command }; `id` is per call.
  if (name === "command_execution" && "command" in record && keys.every((k) => k === "id" || k === "command")) {
    return { command: record.command };
  }
  // ACP parser: acpx.tool_call folds the status-update fields into the input.
  if (fromAcpParser && ("status" in record || "text" in record)) {
    return Object.fromEntries(Object.entries(record).filter(([k]) => k !== "status" && k !== "text"));
  }
  return record;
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
 * Find tool calls sent again and again with the same name and the same input
 * that failed every time. Calls and results are matched by `toolUseId`; a call
 * without a result, or with a successful result, is never counted. Inputs are
 * compared with sorted object keys, so key order does not matter. Returns only
 * groups at or above `minCount`, largest first — the tool name and count, never
 * the input or error text.
 */
export function findRepeatedToolFailures(
  entries: readonly TranscriptEntry[],
  options: RepeatedToolFailureOptions = {},
): RepeatedToolFailure[] {
  const minCount = options.minCount ?? REPEATED_TOOL_FAILURE_THRESHOLD;
  const acpAdapter = options.adapterType !== undefined && ACP_PARSER_ADAPTERS.has(options.adapterType);

  const resultByToolUseId = new Map<string, { isError: boolean; toolName?: string }>();
  for (const entry of entries) {
    if (entry.kind !== "tool_result") continue;
    const toolUseId = entry.toolUseId?.trim();
    if (!toolUseId) continue;
    const previous = resultByToolUseId.get(toolUseId);
    resultByToolUseId.set(toolUseId, {
      isError: entry.isError || previous?.isError === true,
      toolName: entry.toolName ?? previous?.toolName,
    });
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
    const result = resultByToolUseId.get(toolUseId);
    if (result?.isError !== true) continue;
    // The ACP parser stamps `toolName` on its results; native parsers never do.
    const fromAcpParser = acpAdapter && result.toolName !== undefined;
    const input = comparableToolInput(call.name, call.input, fromAcpParser);
    const key = `${call.name}\u0000${canonicalToolInput(input)}`;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { name: call.name, count: 1 });
  }

  return [...counts.values()]
    .filter((failure) => failure.count >= minCount)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
