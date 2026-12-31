import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILTIN_ADAPTER_TYPES } from "../adapters/builtin-adapter-types.js";

// Guard for the operator table in technical-spec/fork/agent-adapters.md
// ("What each adapter records"). A new builtin adapter type must gain a row,
// and every row must stay honest about what the code records.

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const docRelPath = "technical-spec/fork/agent-adapters.md";

const SECTION_HEADING = "## What each adapter records";
const RECORDING_COLUMNS = ["Prompt", "Tool calls", "Final output", "Tokens", "Cost"] as const;
const ALLOWED_CELLS = new Set(["yes", "no", "partly", "not verified"]);

function readDoc(): string {
  return readFileSync(path.join(repoRoot, docRelPath), "utf8");
}

function readSection(): string {
  const doc = readDoc();
  const start = doc.indexOf(SECTION_HEADING);
  if (start < 0) return "";
  const rest = doc.slice(start + SECTION_HEADING.length);
  const next = rest.search(/\n## /);
  return rest.slice(0, next < 0 ? rest.length : next);
}

function tableRows(section: string): string[][] {
  const rows: string[][] = [];
  for (const rawLine of section.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length === 0) continue;
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    if (cells[0] === "Adapter") continue;
    rows.push(cells);
  }
  return rows;
}

function stripCode(cell: string): string {
  return cell.replace(/`/g, "").trim();
}

describe("agent-adapters.md: What each adapter records", () => {
  it("has a section with one row per builtin adapter type", () => {
    const rows = tableRows(readSection());
    const rowTypes = rows.map((row) => stripCode(row[0] ?? ""));
    expect([...rowTypes].sort()).toEqual([...BUILTIN_ADAPTER_TYPES].sort());
  });

  it("plays each recording column with yes, no, partly or not verified", () => {
    const rows = tableRows(readSection());
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const adapter = stripCode(row[0] ?? "");
      if (row.length !== RECORDING_COLUMNS.length + 2) {
        throw new Error(`${adapter}: expected Adapter + 5 recording cells + Proof, got ${row.length} cells`);
      }
      for (let index = 0; index < RECORDING_COLUMNS.length; index += 1) {
        const value = stripCode(row[index + 1] ?? "");
        if (!ALLOWED_CELLS.has(value)) {
          throw new Error(`${adapter}: ${RECORDING_COLUMNS[index]} = "${value}" (allowed: yes, no, partly, not verified)`);
        }
      }
    }
  });

  it("names proof files that exist in the repository", () => {
    const rows = tableRows(readSection());
    for (const row of rows) {
      const adapter = stripCode(row[0] ?? "");
      const proofCell = row[row.length - 1] ?? "";
      const files = [...proofCell.matchAll(/`([^`]+)`/g)].map((match) => match[1]!.trim());
      expect(files.length, `${adapter}: Proof must name at least one file`).toBeGreaterThan(0);
      for (const file of files) {
        expect(file.endsWith(".ts"), `${adapter}: Proof file must be a .ts source file, got ${file}`).toBe(true);
        expect(existsSync(path.join(repoRoot, file)), `${adapter}: proof file missing: ${file}`).toBe(true);
      }
    }
  });

  it("explains how to update the table when an adapter is added", () => {
    const section = readSection();
    expect(section).toMatch(/### How to update this table/);
    expect(section).toContain("builtin-adapter-types.ts");
  });
});
