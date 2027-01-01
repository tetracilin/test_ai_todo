import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(fileURLToPath(new URL("../index.css", import.meta.url)), "utf8");

function cssBlock(selector: string): string {
  // Anchor on the preceding newline so a longer, more specific selector does not match.
  const start = stylesheet.indexOf(`\n${selector} {`);
  expect(start, `Missing CSS selector: ${selector}`).toBeGreaterThanOrEqual(0);

  const bodyStart = stylesheet.indexOf("{", start);
  const bodyEnd = stylesheet.indexOf("\n}", bodyStart);
  expect(bodyEnd, `Missing CSS block end: ${selector}`).toBeGreaterThan(bodyStart);

  return stylesheet.slice(bodyStart + 1, bodyEnd);
}

describe("markdown editor placeholder styles", () => {
  it("keeps the placeholder overlay pass-through", () => {
    // The overlay covers the editable, so it must not intercept clicks on the reply box.
    const block = cssBlock('.paperclip-mdxeditor [class*="_placeholder_"]');

    expect(block).toContain("pointer-events: none;");
    expect(block).not.toContain("pointer-events: auto;");
  });
});
