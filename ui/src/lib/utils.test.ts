import { describe, expect, it } from "vitest";
import { usageNumber } from "./utils";

describe("usageNumber", () => {
  it("returns the value of the first matching finite key", () => {
    const usage = { inputTokens: 12, input_tokens: 99 };
    expect(usageNumber(usage, "inputTokens", "input_tokens")).toBe(12);
  });

  it("skips a key that is missing and uses the next matching key", () => {
    const usage = { input_tokens: 34 };
    expect(usageNumber(usage, "inputTokens", "input_tokens")).toBe(34);
  });

  it("returns 0 when no key matches", () => {
    const usage = { outputTokens: 7 };
    expect(usageNumber(usage, "inputTokens", "input_tokens")).toBe(0);
  });

  it("ignores a value that is not a finite number", () => {
    const usage = { inputTokens: "12", output_tokens: Number.POSITIVE_INFINITY, cachedTokens: Number.NaN };
    expect(usageNumber(usage, "inputTokens", "output_tokens", "cachedTokens")).toBe(0);
  });

  it("uses the first finite key after a non-finite one", () => {
    const usage = { inputTokens: Number.NaN, input_tokens: 5 };
    expect(usageNumber(usage, "inputTokens", "input_tokens")).toBe(5);
  });

  it("returns 0 when usage is null", () => {
    expect(usageNumber(null, "inputTokens", "input_tokens")).toBe(0);
  });
});
