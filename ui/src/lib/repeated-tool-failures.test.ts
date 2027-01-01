import { describe, expect, it } from "vitest";
import { parseAcpxStdoutLine } from "@paperclipai/adapter-utils/acpx-engine/ui";
import { parseCodexStdoutLine } from "@paperclipai/adapter-codex-local/ui";
import type { TranscriptEntry } from "../adapters";
import { findRepeatedToolFailures } from "./repeated-tool-failures";

function call(id: string, name: string, input: unknown, ts = "2026-04-08T12:00:00.000Z"): TranscriptEntry {
  return { kind: "tool_call", ts, name, input, toolUseId: id };
}

function result(id: string, isError: boolean, content = "boom", ts = "2026-04-08T12:00:01.000Z"): TranscriptEntry {
  return { kind: "tool_result", ts, toolUseId: id, content, isError };
}

function repeatedFailures(count: number, name: string, input: unknown, prefix = "call"): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    entries.push(call(`${prefix}-${index}`, name, input));
    entries.push(result(`${prefix}-${index}`, true, `error ${index}`));
  }
  return entries;
}

describe("findRepeatedToolFailures", () => {
  it("returns nothing for 4 identical failures", () => {
    const entries = repeatedFailures(4, "search", { query: "paperclip" });
    expect(findRepeatedToolFailures(entries)).toEqual([]);
  });

  it("returns the tool name and count from 5 identical failures on", () => {
    const entries = repeatedFailures(5, "search", { query: "paperclip" });
    expect(findRepeatedToolFailures(entries)).toEqual([{ name: "search", count: 5 }]);
  });

  it("does not merge failures with different inputs", () => {
    const entries = [
      ...repeatedFailures(3, "search", { query: "paperclip" }, "a"),
      ...repeatedFailures(3, "search", { query: "other" }, "b"),
    ];
    expect(findRepeatedToolFailures(entries)).toEqual([]);
  });

  it("does not count successful results in between", () => {
    const entries = [
      ...repeatedFailures(4, "search", { query: "paperclip" }, "fail"),
      call("ok-1", "search", { query: "paperclip" }),
      result("ok-1", false, "found it"),
    ];
    expect(findRepeatedToolFailures(entries)).toEqual([]);
  });

  it("still counts identical failures that are separated by a success", () => {
    const entries = [
      ...repeatedFailures(2, "search", { query: "paperclip" }, "fail-a"),
      call("ok-1", "search", { query: "paperclip" }),
      result("ok-1", false, "found it"),
      ...repeatedFailures(3, "search", { query: "paperclip" }, "fail-b"),
    ];
    expect(findRepeatedToolFailures(entries)).toEqual([{ name: "search", count: 5 }]);
  });

  it("does not count a call without a result", () => {
    const entries = [
      ...repeatedFailures(4, "search", { query: "paperclip" }),
      call("orphan", "search", { query: "paperclip" }),
    ];
    expect(findRepeatedToolFailures(entries)).toEqual([]);
  });

  it("ignores the order of object keys in the input", () => {
    const entries: TranscriptEntry[] = [];
    for (let index = 0; index < 5; index += 1) {
      const input =
        index % 2 === 0
          ? { range: { from: 1, to: 10 }, query: "paperclip" }
          : { query: "paperclip", range: { to: 10, from: 1 } };
      entries.push(call(`call-${index}`, "search", input));
      entries.push(result(`call-${index}`, true));
    }
    expect(findRepeatedToolFailures(entries)).toEqual([{ name: "search", count: 5 }]);
  });

  it("counts streamed tool_call status updates for one toolUseId once", () => {
    const entries: TranscriptEntry[] = [
      call("call-1", "search", { query: "paperclip", status: "pending" }),
      call("call-1", "search", { query: "paperclip", status: "running" }),
      result("call-1", true),
    ];
    expect(findRepeatedToolFailures(entries, { minCount: 1 })).toEqual([{ name: "search", count: 1 }]);
  });

  it("returns name and count only, never input or error text", () => {
    const entries = repeatedFailures(5, "search", { query: "secret-input-value" });
    const failures = findRepeatedToolFailures(entries);
    expect(JSON.stringify(failures)).not.toContain("secret-input-value");
    expect(JSON.stringify(failures)).not.toContain("error 0");
    expect(Object.keys(failures[0] ?? {}).sort()).toEqual(["count", "name"]);
  });

  it("matches repeated failing Codex command_execution calls with distinct ids", () => {
    const lines: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      lines.push(JSON.stringify({ type: "item.started", item: { id: `cmd-${i}`, type: "command_execution", command: "pnpm test" } }));
      lines.push(JSON.stringify({ type: "item.completed", item: { id: `cmd-${i}`, type: "command_execution", command: "pnpm test", status: "failed", exit_code: 1 } }));
    }
    lines.push(JSON.stringify({ type: "item.started", item: { id: "cmd-x", type: "command_execution", command: "pnpm build" } }));
    lines.push(JSON.stringify({ type: "item.completed", item: { id: "cmd-x", type: "command_execution", command: "pnpm build", status: "failed", exit_code: 1 } }));
    const entries = lines.flatMap((line) => parseCodexStdoutLine(line, "2026-04-08T12:00:00.000Z"));
    expect(findRepeatedToolFailures(entries)).toEqual([{ name: "command_execution", count: 5 }]);
  });

  it("matches repeated failing ACP tool calls whose update text differs", () => {
    const lines = Array.from({ length: 5 }, (_, i) =>
      JSON.stringify({ type: "acpx.tool_call", name: "read", toolCallId: `tool-${i}`, status: "failed", text: `ENOENT ${i}`, input: { file: "x" } }));
    const entries = lines.flatMap((line) => parseAcpxStdoutLine(line, "2026-04-08T12:00:00.000Z"));
    expect(findRepeatedToolFailures(entries, { adapterType: "claude_local" })).toEqual([{ name: "read", count: 5 }]);
  });

  it("does not merge calls that differ only in text, id or status arguments", () => {
    const entries: TranscriptEntry[] = [];
    for (const key of ["text", "id", "status"]) {
      for (let index = 0; index < 5; index += 1) {
        entries.push(call(`${key}-${index}`, `tool_${key}`, { [key]: `${key}-${index}` }));
        entries.push(result(`${key}-${index}`, true));
      }
    }
    expect(findRepeatedToolFailures(entries)).toEqual([]);
    expect(findRepeatedToolFailures(entries, { adapterType: "codex_local" })).toEqual([]);
  });
});
