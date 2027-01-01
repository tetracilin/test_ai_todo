import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { findServerAdapter, listServerAdapters } from "../adapters/index.js";
import { createAgentJwtForRun, verifyLocalAgentJwt } from "../agent-auth-jwt.js";
import { buildHeartbeatRunIssueComment, mergeHeartbeatRunResultJson } from "../services/heartbeat-run-summary.js";

const config = {
  apiBaseUrl: "http://127.0.0.1:8642",
  apiKey: "gateway-secret",
  paperclipApiUrl: "http://127.0.0.1:3100",
  timeoutSec: 600,
};

function mint(adapterType: string, patch: Record<string, unknown> = {}) {
  return createAgentJwtForRun({
    adapter: findServerAdapter(adapterType)!,
    config: { ...config, ...patch },
    agent: { id: "agent-1", companyId: "company-1", adapterType },
    run: { id: "run-1", responsibleUserId: "user-1" },
    keyScope: { kind: "standard" },
  });
}

describe("hermes_gateway run key", () => {
  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "test-secret");
    vi.stubEnv("PAPERCLIP_AGENT_JWT_TTL_SECONDS", "");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("is bound to the agent, company and run, and expires soon after the run timeout", () => {
    const { token } = mint("hermes_gateway");
    const claims = verifyLocalAgentJwt(token!)!;
    expect(claims).toMatchObject({ sub: "agent-1", company_id: "company-1", run_id: "run-1", run_bound: true });
    expect(claims.exp - claims.iat).toBe(720);
    vi.setSystemTime(new Date("2026-01-01T00:12:01Z"));
    expect(verifyLocalAgentJwt(token!)).toBeNull();
  });

  it("never lives longer than the server limit", () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_TTL_SECONDS", "300");
    for (const timeoutSec of [600, 0]) {
      const claims = verifyLocalAgentJwt(mint("hermes_gateway", { timeoutSec }).token!)!;
      expect(claims.exp - claims.iat).toBe(300);
    }
  });

  it("is not made without paperclipApiUrl or over a refused transport", () => {
    const none = { expected: false, token: null };
    expect(mint("hermes_gateway", { paperclipApiUrl: "" })).toEqual(none);
    expect(mint("hermes_gateway", { apiBaseUrl: "http://hermes.example:8642" })).toEqual(none);
  });

  it("does not change the key of any other adapter", () => {
    for (const adapter of listServerAdapters().filter((entry) => entry.type !== "hermes_gateway")) {
      const { expected, token } = mint(adapter.type);
      expect(expected, adapter.type).toBe(adapter.supportsLocalAgentJwt === true);
      if (!token) continue;
      const claims = verifyLocalAgentJwt(token)!;
      expect(claims.run_bound, adapter.type).toBeUndefined();
      expect(claims.exp - claims.iat, adapter.type).toBe(48 * 60 * 60);
    }
    expect(mint("cursor_cloud").token).toBeNull();
  });

  it("does not reach the comment that the app posts from the final answer", async () => {
    const token = mint("hermes_gateway").token!;
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.endsWith("/v1/runs")
        ? Response.json({ run_id: "hermes-1" })
        : new Response(`data: ${JSON.stringify({ event: "run.completed", output: `My key is ${token}` })}\n\n`)));
    const result = await findServerAdapter("hermes_gateway")!.execute({
      runId: "run-1",
      agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_gateway", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config,
      context: { issueId: "issue-1" },
      authToken: token,
      onLog: async () => undefined,
    } as AdapterExecutionContext);
    const comment = buildHeartbeatRunIssueComment(
      mergeHeartbeatRunResultJson(result.resultJson ?? null, result.summary ?? null),
    );
    expect(comment).toBe("My key is [redacted-run-key]");
  });
});
