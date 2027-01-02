import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute } from "./execute.js";
import { resolvePaperclipBaseUrl, resolveRunBoundAgentJwt } from "./run-key.js";

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const fakeKey = (run: string) => `${part({ alg: "HS256", typ: "JWT" })}.${part({ run_id: run })}.${"s1G-_".repeat(8)}`;
const RUN_KEY = fakeKey("run-new");
const OLD_KEY = fakeKey("run-old");
const safeConfig = {
  apiBaseUrl: "http://127.0.0.1:8642",
  apiKey: "gateway-secret",
  paperclipApiUrl: "https://paperclip.example/api/",
  timeoutSec: 5,
};

async function run(input: {
  config?: Record<string, unknown>; events?: object[]; createStatus?: number; polledStatus?: string;
  context?: Record<string, unknown>;
} = {}) {
  const logs: string[] = [];
  const metas: unknown[] = [];
  const bodies: Array<{ input: string; instructions: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/v1/runs")) {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (input.createStatus) return new Response(JSON.stringify({ error: body.instructions }), { status: input.createStatus });
      return Response.json({ run_id: "hermes-1" });
    }
    if (url.endsWith("/events")) {
      const events = input.events ?? [{ event: "run.completed", output: "ok" }];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    }
    return Response.json({ status: input.polledStatus ?? "running" });
  }));
  const ctx = {
    runId: "run-new",
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_gateway", adapterConfig: {} },
    runtime: { sessionId: "old-session", sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: input.config ?? safeConfig,
    context: { issueId: "issue-1", ...input.context },
    authToken: RUN_KEY,
    onLog: async (_stream: string, chunk: string) => void logs.push(chunk),
    onMeta: async (meta: unknown) => void metas.push(meta),
  } as unknown as AdapterExecutionContext;
  const result = await execute(ctx);
  return { result, body: bodies[0]!, log: logs.join(""), meta: JSON.stringify(metas) };
}

afterEach(() => vi.unstubAllGlobals());

describe("run key: when it is allowed", () => {
  it("lives as long as the run timeout plus two minutes", () => {
    expect(resolveRunBoundAgentJwt(safeConfig)).toEqual({ ttlSeconds: 125 });
    expect(resolveRunBoundAgentJwt({ ...safeConfig, timeoutSec: undefined })).toEqual({ ttlSeconds: 1920 });
    expect(resolveRunBoundAgentJwt({ ...safeConfig, timeoutSec: 0 })).toEqual({ ttlSeconds: null });
  });

  it.each([
    ["no paperclipApiUrl", { paperclipApiUrl: undefined }],
    ["an unusable paperclipApiUrl", { paperclipApiUrl: "https://x.example/'$(id)" }],
    ["remote plain HTTP to Hermes", { apiBaseUrl: "http://192.168.1.25:8642" }],
    ["remote plain HTTP to Paperclip", { paperclipApiUrl: "http://192.168.1.10:3100" }],
  ])("gives no key with %s", (_name, patch) => {
    expect(resolveRunBoundAgentJwt({ ...safeConfig, ...patch })).toBeNull();
  });

  it("follows the insecure transport switch of the adapter", () => {
    expect(resolveRunBoundAgentJwt({
      ...safeConfig, apiBaseUrl: "http://192.168.1.25:8642", dangerouslyAllowInsecureRemoteHttp: true,
    })).not.toBeNull();
  });

  it("removes a trailing /api from the base URL", () => {
    expect(resolvePaperclipBaseUrl(safeConfig)).toBe("https://paperclip.example");
  });
});

describe("run key: how it is sent", () => {
  it("is in the instructions once, with the run ID, and not in the saved input", async () => {
    const { body } = await run();
    expect(body.instructions.split(RUN_KEY)).toHaveLength(2);
    expect(body.instructions).toContain("Paperclip API access (run run-new)");
    expect(body.instructions).toContain("Keys and run IDs from earlier messages are dead");
    expect(body.instructions).toContain("$PAPERCLIP_API_URL/api/issues/issue-1");
    expect(body.input).not.toContain(RUN_KEY);
  });

  it("is not sent without paperclipApiUrl, even when the server passes one", async () => {
    const { body } = await run({ config: { ...safeConfig, paperclipApiUrl: "" } });
    expect(JSON.stringify(body)).not.toContain(RUN_KEY);
    expect(body.instructions).not.toContain("Paperclip API access");
  });
});

describe("run key: who may close the task", () => {
  const mention = (issue?: object) => ({ wakeReason: "issue_comment_mentioned", ...(issue ? { paperclipIssue: issue } : {}) });

  it.each([
    ["another agent", "agent-2"],
    ["a person or nobody", null],
  ])("does not tell a mentioned agent to close a task of %s", async (_name, assigneeAgentId) => {
    const { body } = await run({ context: mention({ id: "issue-1", assigneeAgentId }) });
    expect(body.instructions).not.toContain('"status":"done"');
    expect(body.instructions).not.toContain('"status":"blocked"');
    expect(body.instructions).toContain("Do not change the status or the assignee of the task unless the comment asks for it");
    expect(body.instructions).toContain("$T/documents/result");
    expect(body.input).not.toContain("clear final disposition");
  });

  it.each(["workspace_busy_retry", "process_lost_retry", "missing_issue_comment"])(
    "still does not tell a mentioned agent to close the task in a retry (%s)",
    async (wakeReason) => {
      const context = { wakeReason, source: "comment.mention", paperclipIssue: { id: "issue-1", assigneeAgentId: "agent-2" } };
      const { body } = await run({ context });
      expect(body.instructions).not.toContain('"status":"done"');
      expect(body.instructions).not.toContain('"status":"blocked"');
      expect(body.input).not.toContain("clear final disposition");
    },
  );

  it.each([
    ["reviews a task of another agent", { wakeReason: "execution_review_requested", source: "issue.execution_stage", paperclipIssue: { id: "issue-1", assigneeAgentId: "agent-2" } }],
    ["was mentioned first and is the assignee at the retry", { wakeReason: "workspace_busy_retry", source: "comment.mention", paperclipIssue: { id: "issue-1", assigneeAgentId: "agent-1" } }],
    ["is the assignee and is mentioned", mention({ id: "issue-1", assigneeAgentId: "agent-1" })],
    ["is mentioned and the assignee is unknown", mention()],
    ["was given the task", { wakeReason: "issue_assigned", paperclipIssue: { id: "issue-1", assigneeAgentId: "agent-1" } }],
  ])("tells the agent to close the task when it %s", async (_name, context) => {
    const { body } = await run({ context });
    expect(body.instructions).toContain('"status":"done"');
    expect(body.instructions).not.toContain("You were mentioned in a comment");
    expect(body.input).toContain("clear final disposition");
  });
});

describe("run key: where it must not appear", () => {
  it("is redacted from the recorded prompt", async () => {
    const { meta } = await run();
    expect(meta).toContain("Paperclip API access");
    expect(meta).not.toContain(RUN_KEY);
  });

  it("is redacted from the log and the final answer, also an old key", async () => {
    const answer = `new ${RUN_KEY} old ${OLD_KEY}`;
    const { result, log } = await run({ events: [
      { event: "tool.started", preview: `export K='${RUN_KEY}'` },
      { event: "run.completed", output: answer, session_id: RUN_KEY },
    ] });
    for (const text of [log, JSON.stringify(result)]) {
      expect(text).not.toContain(RUN_KEY);
      expect(text).not.toContain(OLD_KEY);
      expect(text).toContain("[redacted-run-key]");
    }
  });

  it.each([1, 7, 40])("is redacted from streamed text in pieces of %i characters", async (size) => {
    const text = `key=${RUN_KEY} end`;
    const pieces = text.match(new RegExp(`.{1,${size}}`, "g"))!;
    const { result, log } = await run({ events: [
      ...pieces.map((delta) => ({ event: "message.delta", delta })),
      { event: "run.completed" },
    ] });
    const streamed = [...log.matchAll(/event=message\.delta data=(.*)/g)].map((m) => JSON.parse(m[1]!).delta).join("");
    expect(streamed).toBe("key=[redacted-run-key] end");
    expect(log).not.toContain(RUN_KEY.slice(0, 20));
    expect(result.summary).not.toContain(RUN_KEY.slice(0, 20));
  });

  it("keeps the last streamed text when it only looks like the start of a key", async () => {
    const { result } = await run({ events: [
      { event: "message.delta", delta: "the variable e" }, { event: "message.delta", delta: "." }, { event: "run.completed" },
    ] });
    expect(result.summary).toBe("the variable e.");
  });

  it("logs the held text, redacted, when polling reports the end of the run", async () => {
    const { result, log } = await run({
      events: [{ event: "message.delta", delta: `key ${RUN_KEY}` }], polledStatus: "completed",
    });
    expect(result.summary).toBe("key [redacted-run-key]");
    expect(log).toContain('data={"delta":"[redacted-run-key]"}');
  });

  it("is redacted from an error that repeats the request", async () => {
    const { result } = await run({ createStatus: 400 });
    expect(result.exitCode).toBe(1);
    expect(JSON.stringify(result)).not.toContain(RUN_KEY);
  });
});
