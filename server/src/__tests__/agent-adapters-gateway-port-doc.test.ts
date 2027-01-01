import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Guard for the "Connect to a Hermes Gateway securely" section of
// technical-spec/fork/agent-adapters.md. Issue #122: the guide used to hard-code
// port 8443, which is often already taken on the host, so readers must be told to
// check the ports in use and pick a free one (same example port in every command).

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const docRelPath = "technical-spec/fork/agent-adapters.md";

const SECTION_HEADING = "## Connect to a Hermes Gateway securely";

function readGatewayGuide(): string {
  const doc = readFileSync(path.join(repoRoot, docRelPath), "utf8");
  const start = doc.indexOf(SECTION_HEADING);
  expect(start, `${docRelPath} must have a "${SECTION_HEADING}" section`).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + SECTION_HEADING.length);
  const next = rest.search(/\n## /);
  return rest.slice(0, next < 0 ? rest.length : next);
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

describe("agent-adapters.md: Hermes gateway port guide", () => {
  it("tells the reader to list the ports in use before choosing one", () => {
    const section = readGatewayGuide();
    expect(section).toContain("tailscale serve status");
    expect(section).toContain("ss -ltn");
    expect(section).toMatch(/free port/i);
  });

  it("uses the same example HTTPS port in every command and does not hard-code 8443", () => {
    const section = readGatewayGuide();
    expect(section).not.toMatch(/:8443\b/);

    const servePorts = [...section.matchAll(/--https=(\d+)/g)].map((match) => match[1]!);
    const urlPorts = [...section.matchAll(/\.ts\.net:(\d+)/g)].map((match) => match[1]!);
    expect(servePorts.length, "expected one tailscale serve --https=<port> command").toBeGreaterThan(0);
    expect(urlPorts.length, "expected at least one https://<gateway-host>.<tailnet>.ts.net:<port> URL").toBeGreaterThan(0);
    expect(unique([...servePorts, ...urlPorts])).toHaveLength(1);
  });

  it("names 404 and 502 as the sign that the port is taken by another server", () => {
    const section = readGatewayGuide();
    expect(section).toMatch(/\b404\b/);
    expect(section).toMatch(/\b502\b/);
  });

  it("warns that /health needs no key and shows a protected-endpoint key check", () => {
    const section = readGatewayGuide();
    expect(section).toMatch(/\/health[^\n]*needs no key/i);
    expect(section).toMatch(/Authorization: Bearer/);
    expect(section).toContain("/v1/models");
    expect(section).toMatch(/expect 200/i);
    expect(section).toMatch(/\b401\b/);
    // Test now only calls /health, so the guide must not claim it proves the key.
    expect(section).not.toMatch(/Test now\*{0,2}\s+is the check that the key works/i);
  });
});
