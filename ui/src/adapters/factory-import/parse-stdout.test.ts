import { describe, expect, it } from "vitest";
import { buildTranscript } from "../transcript";
import { getUIAdapter } from "../registry";
import { parseFactoryImportStdoutLine } from "./parse-stdout";

const ts = "2027-01-01T10:00:00.000Z";

describe("factory_import UI parser", () => {
  it("parses one TranscriptEntry JSON per line", () => {
    const entry = { kind: "tool_call", ts, name: "Bash", input: { command: "ls" }, toolUseId: "t1" };
    expect(parseFactoryImportStdoutLine(JSON.stringify(entry), "2030-01-01T00:00:00.000Z")).toEqual([entry]);
  });

  it("renders an invalid line as stdout text", () => {
    expect(parseFactoryImportStdoutLine("{not json", ts)).toEqual([{ kind: "stdout", ts, text: "{not json" }]);
    expect(parseFactoryImportStdoutLine('{"kind":"nope"}', ts)).toEqual([
      { kind: "stdout", ts, text: '{"kind":"nope"}' },
    ]);
  });

  it("renders an entry with missing required fields as stdout text", () => {
    const line = JSON.stringify({ kind: "result", ts, text: "done", subtype: "success" });
    expect(parseFactoryImportStdoutLine(line, ts)).toEqual([{ kind: "stdout", ts, text: line }]);
    const toolResult = JSON.stringify({ kind: "tool_result", ts, toolUseId: "t1" });
    expect(parseFactoryImportStdoutLine(toolResult, ts)).toEqual([{ kind: "stdout", ts, text: toolResult }]);
  });

  it("renders an imported run's prompt, tool calls with results and final output", () => {
    const entries = [
      { kind: "user", ts, text: "fix the bug" },
      { kind: "tool_call", ts, name: "Bash", input: { command: "ls" }, toolUseId: "t1" },
      { kind: "tool_result", ts, toolUseId: "t1", content: "a.txt", isError: false },
      { kind: "assistant", ts, text: "all done" },
    ];
    const chunks = entries.map((e) => ({ ts, stream: "stdout" as const, chunk: `${JSON.stringify(e)}\n` }));
    const adapter = getUIAdapter("factory_import");
    expect(adapter.type).toBe("factory_import");
    expect(buildTranscript(chunks, adapter.parseStdoutLine)).toEqual(entries);
  });
});
