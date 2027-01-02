import { describe, expect, it } from "vitest";
import { createSecretRedactor, redactStringsInValue } from "./secret-redaction.js";

const bearer = (value: string) => value.replace(/Bearer\s+[^\s"]+/g, "Bearer [redacted]");

describe("createSecretRedactor", () => {
  it("masks a secret containing a scheme word whole, before the adapter's own pattern", () => {
    const secret = "Bearer alpha bravo";
    expect(createSecretRedactor([secret], { sanitize: bearer })(`key: ${secret}.`)).toBe("key: [redacted len=18].");
  });

  it("runs the adapter's own pattern first for an ordinary secret", () => {
    expect(createSecretRedactor(["abcdef"], { sanitize: bearer })("Bearer abcdef and abcdef")).toBe("Bearer [redacted] and [redacted len=6]");
  });

  it("masks a secret with spaces whole when the adapter's pattern would cut it after a scheme word", () => {
    const redact = createSecretRedactor(["alpha bravo invented"], { sanitize: bearer });
    expect(redact("Authorization: Bearer alpha bravo invented")).not.toMatch(/alpha|bravo|invented/);
  });

  it("masks the JSON-escaped form and leaves values below the minimum", () => {
    const redact = createSecretRedactor(['a"secret', "ok", null, ""], { minLength: 4 });
    expect(redact(JSON.stringify({ k: 'a"secret', s: "ok" }))).toBe('{"k":"[redacted len=9]","s":"ok"}');
  });

  it("walks plain objects and arrays only", () => {
    const at = new Date();
    expect(redactStringsInValue({ a: ["x secret"], at, n: 1, no: null }, createSecretRedactor(["secret"]))).toEqual({ a: ["x [redacted len=6]"], at, n: 1, no: null });
  });
});
