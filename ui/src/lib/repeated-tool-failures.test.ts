import { describe, expect, it } from "vitest";
import type { TranscriptEntry } from "../adapters";
import {
  REPEATED_TOOL_FAILURE_THRESHOLD,
  canonicalToolInput,
  findRepeatedToolFailures,
} from "./repeated-tool-failures";

function call(id: string, name: string, input: unknown, ts = "2026-04-08T12:00:00.000Z"): TranscriptEntry {
  return { kind: "tool_call", ts, name, input, toolUseId: id };
}

function result(
  id: string,
  isError: boolean,
  content = "boom",
  ts = "2026-04-08T12:00:01.000Z",
): TranscriptEntry {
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
  it("uses a threshold of 5 identical failures", () => {
    expect(REPEATED_TOOL_FAILURE_THRESHOLD).toBe(5);
  });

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
    expect(findRepeatedToolFailures(entries, 3)).toEqual([
      { name: "search", count: 3 },
      { name: "search", count: 3 },
    ]);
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
    expect(findRepeatedToolFailures(entries, 1)).toEqual([{ name: "search", count: 1 }]);
  });

  it("separates failures of different tools", () => {
    const entries = [
      ...repeatedFailures(5, "search", { query: "paperclip" }, "search"),
      ...repeatedFailures(5, "read", { path: "README.md" }, "read"),
    ];
    expect(findRepeatedToolFailures(entries, 1)).toHaveLength(2);
    expect(findRepeatedToolFailures(entries)).toEqual([
      { name: "read", count: 5 },
      { name: "search", count: 5 },
    ]);
  });

  it("returns name and count only, never input or error text", () => {
    const entries = repeatedFailures(5, "search", { query: "secret-input-value" });
    const failures = findRepeatedToolFailures(entries);
    expect(JSON.stringify(failures)).not.toContain("secret-input-value");
    expect(JSON.stringify(failures)).not.toContain("error 0");
    expect(Object.keys(failures[0] ?? {}).sort()).toEqual(["count", "name"]);
  });

  it("canonicalizes nested objects regardless of key order", () => {
    expect(canonicalToolInput({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: true } })).toBe(
      canonicalToolInput({ a: { c: true, d: [2, { x: 2, y: 1 }] }, b: 1 }),
    );
    expect(canonicalToolInput({ a: 1 })).not.toBe(canonicalToolInput({ a: 2 }));
  });
});
