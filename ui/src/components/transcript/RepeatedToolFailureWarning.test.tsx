// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TranscriptEntry } from "../../adapters";
import { RepeatedToolFailureWarning } from "./RepeatedToolFailureWarning";

function failingCalls(count: number): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    entries.push({
      kind: "tool_call",
      ts: `2026-04-08T12:00:0${index}.000Z`,
      name: "search",
      toolUseId: `call-${index}`,
      input: { query: "secret-input-value" },
    });
    entries.push({
      kind: "tool_result",
      ts: `2026-04-08T12:00:0${index}.500Z`,
      toolUseId: `call-${index}`,
      content: "secret-error-text",
      isError: true,
    });
  }
  return entries;
}

describe("RepeatedToolFailureWarning", () => {
  it("renders nothing for 4 identical failures", () => {
    const html = renderToStaticMarkup(<RepeatedToolFailureWarning entries={failingCalls(4)} />);
    expect(html).toBe("");
  });

  it("shows the tool name and the count from 5 identical failures on", () => {
    const html = renderToStaticMarkup(<RepeatedToolFailureWarning entries={failingCalls(5)} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("search");
    expect(html).toContain("5");
    expect(html).toContain("failed");
  });

  it("never shows the input or the error text", () => {
    const html = renderToStaticMarkup(<RepeatedToolFailureWarning entries={failingCalls(6)} />);
    expect(html).not.toContain("secret-input-value");
    expect(html).not.toContain("secret-error-text");
  });
});
