import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import {
  buildAgentParams,
  buildRecordedPrompt,
  execute,
  resolveClaimedApiKeyPath,
  resolveSessionKey,
} from "./execute.js";

const wsMock = vi.hoisted(() => ({
  sentFrames: [] as Array<Record<string, unknown>>,
  agentPayload: null as Record<string, unknown> | null,
  agentEvent: null as Record<string, unknown> | null,
}));

vi.mock("ws", () => {
  type Listener = (...args: unknown[]) => void;

  class FakeWebSocket {
    static readonly OPEN = 1;
    readyState = 1;
    private listeners = new Map<string, Listener[]>();

    constructor(_url: string, _options?: unknown) {
      queueMicrotask(() => {
        this.emit("open");
        this.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              type: "event",
              event: "connect.challenge",
              payload: { nonce: "test-nonce" },
            }),
          ),
        );
      });
    }

    on(event: string, listener: Listener) {
      const entries = this.listeners.get(event) ?? [];
      entries.push(listener);
      this.listeners.set(event, entries);
      return this;
    }

    once(event: string, listener: Listener) {
      const wrapped: Listener = (...args) => {
        this.off(event, wrapped);
        listener(...args);
      };
      return this.on(event, wrapped);
    }

    off(event: string, listener: Listener) {
      const entries = this.listeners.get(event);
      if (!entries) return this;
      const index = entries.indexOf(listener);
      if (index >= 0) entries.splice(index, 1);
      return this;
    }

    send(payload: string) {
      const frame = JSON.parse(payload) as Record<string, unknown>;
      wsMock.sentFrames.push(frame);
      if (frame.method === "connect") {
        this.respond(frame, { protocol: 4 });
      } else if (frame.method === "agent") {
        if (wsMock.agentEvent) {
          this.emit(
            "message",
            Buffer.from(JSON.stringify({ type: "event", event: "agent", payload: { runId: "pc-run-1", stream: "assistant", data: wsMock.agentEvent } })),
          );
        }
        this.respond(frame, wsMock.agentPayload ?? { status: "ok", runId: "run-123", result: { text: "done" } });
      }
    }

    close() {
      this.readyState = 3;
    }

    private respond(frame: Record<string, unknown>, payload: unknown) {
      queueMicrotask(() => {
        this.emit(
          "message",
          Buffer.from(JSON.stringify({ type: "res", id: frame.id, ok: true, payload })),
        );
      });
    }

    private emit(event: string, ...args: unknown[]) {
      for (const listener of [...(this.listeners.get(event) ?? [])]) {
        listener(...args);
      }
    }
  }

  return { WebSocket: FakeWebSocket };
});

function makeCtx(config: Record<string, unknown>): AdapterExecutionContext {
  return {
    runId: "pc-run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "OpenClaw",
      adapterType: "openclaw_gateway",
      adapterConfig: config,
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config,
    context: {
      issueId: "issue-1",
      wakeReason: "manual",
      paperclipWake: {
        issue: { identifier: "PAP-1", title: "Do the thing" },
      },
    },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
  };
}

function sentAgentParams(): Record<string, unknown> {
  const frame = wsMock.sentFrames.find((entry) => entry.method === "agent") as
    | { params?: Record<string, unknown> }
    | undefined;
  return frame?.params ?? {};
}

function recordedMeta(ctx: AdapterExecutionContext): {
  prompt?: string;
  promptMetrics?: Record<string, number>;
} {
  return ((ctx.onMeta as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] ?? {}) as {
    prompt?: string;
    promptMetrics?: Record<string, number>;
  };
}

afterEach(() => {
  wsMock.sentFrames.length = 0;
  vi.restoreAllMocks();
});

describe("resolveSessionKey", () => {
  it("prefixes run-scoped session keys with the configured agent", () => {
    expect(
      resolveSessionKey({
        strategy: "run",
        configuredSessionKey: null,
        agentId: "meridian",
        runId: "run-123",
        issueId: null,
      }),
    ).toBe("agent:meridian:paperclip:run:run-123");
  });

  it("prefixes issue-scoped session keys with the configured agent", () => {
    expect(
      resolveSessionKey({
        strategy: "issue",
        configuredSessionKey: null,
        agentId: "meridian",
        runId: "run-123",
        issueId: "issue-456",
      }),
    ).toBe("agent:meridian:paperclip:issue:issue-456");
  });

  it("prefixes fixed session keys with the configured agent", () => {
    expect(
      resolveSessionKey({
        strategy: "fixed",
        configuredSessionKey: "paperclip",
        agentId: "meridian",
        runId: "run-123",
        issueId: null,
      }),
    ).toBe("agent:meridian:paperclip");
  });

  it("does not double-prefix an already-routed session key", () => {
    expect(
      resolveSessionKey({
        strategy: "fixed",
        configuredSessionKey: "agent:meridian:paperclip",
        agentId: "meridian",
        runId: "run-123",
        issueId: null,
      }),
    ).toBe("agent:meridian:paperclip");
  });

  it("falls back to the configured key when the issue strategy has no issue id", () => {
    expect(
      resolveSessionKey({
        strategy: "issue",
        configuredSessionKey: "paperclip",
        agentId: "meridian",
        runId: "run-123",
        issueId: null,
      }),
    ).toBe("agent:meridian:paperclip");
  });

  it("uses the default 'paperclip' key and no prefix when neither session key nor agent is configured", () => {
    expect(
      resolveSessionKey({
        strategy: "fixed",
        configuredSessionKey: null,
        agentId: null,
        runId: "run-123",
        issueId: null,
      }),
    ).toBe("paperclip");
  });
});

describe("buildAgentParams", () => {
  it("strips root-level paperclip fields from gateway agent params", () => {
    expect(
      buildAgentParams({
        payloadTemplate: {
          text: "old text",
          paperclip: { stale: true },
          keep: "value",
        },
        message: "wake text",
        sessionKey: "agent:meridian:paperclip:issue:issue-456",
        runId: "run-123",
        configuredAgentId: "meridian",
        waitTimeoutMs: 30_000,
      }),
    ).toEqual({
      keep: "value",
      message: "wake text",
      sessionKey: "agent:meridian:paperclip:issue:issue-456",
      idempotencyKey: "run-123",
      agentId: "meridian",
      timeout: 30_000,
    });
  });

  it("preserves an explicit agentId and timeout from the payload template", () => {
    expect(
      buildAgentParams({
        payloadTemplate: {
          agentId: "template-agent",
          timeout: 5_000,
        },
        message: "wake text",
        sessionKey: "paperclip",
        runId: "run-123",
        configuredAgentId: "configured-agent",
        waitTimeoutMs: 30_000,
      }),
    ).toEqual({
      agentId: "template-agent",
      timeout: 5_000,
      message: "wake text",
      sessionKey: "paperclip",
      idempotencyKey: "run-123",
    });
  });

  it("does not add agentId when none is configured or templated, and fills timeout from waitTimeoutMs", () => {
    const params = buildAgentParams({
      payloadTemplate: {},
      message: "m",
      sessionKey: "paperclip",
      runId: "run-1",
      configuredAgentId: null,
      waitTimeoutMs: 7_000,
    });
    expect(params).not.toHaveProperty("agentId");
    expect(params.timeout).toBe(7_000);
  });
});

describe("buildRecordedPrompt", () => {
  it("joins the template message and wake text and counts each part", () => {
    const { prompt, promptMetrics } = buildRecordedPrompt({
      templateMessage: "Do the thing",
      wakeText: "wake body",
    });

    expect(prompt).toBe("Do the thing\n\nwake body");
    expect(promptMetrics).toEqual({
      promptChars: prompt.length,
      templateMessageChars: "Do the thing".length,
      wakeTextChars: "wake body".length,
    });
  });

  it("records the wake text alone when there is no template message", () => {
    const { prompt, promptMetrics } = buildRecordedPrompt({
      templateMessage: null,
      wakeText: "wake body",
    });

    expect(prompt).toBe("wake body");
    expect(promptMetrics).toEqual({
      promptChars: "wake body".length,
      templateMessageChars: 0,
      wakeTextChars: "wake body".length,
    });
  });
});

describe("execute", () => {
  it("records the prompt and prompt metrics without changing the parameters sent to the gateway", async () => {
    const config = {
      url: "ws://127.0.0.1:9999",
      timeoutSec: 5,
      disableDeviceAuth: true,
      payloadTemplate: { message: "Do the thing" },
    };
    const ctx = makeCtx(config);
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);

    const params = sentAgentParams();

    // The parameters sent to the gateway keep the same keys and raw values.
    expect(Object.keys(params).sort()).toEqual(["idempotencyKey", "message", "sessionKey", "timeout"]);
    expect(params).toEqual({
      message: expect.stringContaining("Do the thing"),
      sessionKey: "paperclip:issue:issue-1",
      idempotencyKey: "pc-run-1",
      timeout: 5_000,
    });

    const meta = recordedMeta(ctx);
    expect(meta.prompt).toBe(String(params.message));
    expect(meta.promptMetrics).toEqual({
      promptChars: meta.prompt!.length,
      templateMessageChars: "Do the thing".length,
      wakeTextChars: String(params.message).length - "Do the thing".length - 2,
    });
  });

  it("redacts tokens, passwords, the session key and header values from the recorded prompt", async () => {
    const token = "invented-token-a1b2c3";
    const password = "invented-password-d4e5f6";
    const deviceToken = "invented-device-token-g7h8i9";
    const sessionKey = "invented-session-key-j1k2l3";
    const headerValue = "invented-header-value-m4n5o6";
    const config = {
      url: "ws://127.0.0.1:9999",
      timeoutSec: 5,
      disableDeviceAuth: true,
      agentId: "meridian",
      sessionKeyStrategy: "fixed",
      sessionKey,
      authToken: token,
      password,
      deviceToken,
      headers: { "x-openclaw-header-secret": headerValue },
      payloadTemplate: {
        message: `Run with ${token}, password ${password}, device ${deviceToken}, session ${sessionKey}, header ${headerValue}, and Authorization: Bearer ${token}.`,
      },
    };
    const ctx = makeCtx(config);
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);

    const params = sentAgentParams();

    // The gateway still receives the raw message; redaction is only for the recorded prompt.
    expect(params.message).toContain(token);
    expect(params.message).toContain(password);
    expect(params.message).toContain(sessionKey);
    expect(params.message).toContain(headerValue);
    expect(params.agentId).toBe("meridian");
    expect(params.sessionKey).toBe(`agent:meridian:${sessionKey}`);

    const meta = recordedMeta(ctx);
    expect(meta.prompt).toContain("Run with [redacted len=");
    for (const secret of [
      token,
      password,
      deviceToken,
      sessionKey,
      headerValue,
      `agent:meridian:${sessionKey}`,
    ]) {
      expect(meta.prompt).not.toContain(secret);
    }
    expect(meta.prompt).not.toContain(`Bearer ${token}`);
    expect(meta.promptMetrics?.promptChars).toBe(meta.prompt!.length);
  });

  it("masks a configured secret containing an authorization scheme word in full", async () => {
    const password = "Bearer alpha bravo invented";
    const config = {
      url: "ws://127.0.0.1:9999",
      timeoutSec: 5,
      disableDeviceAuth: true,
      password,
      payloadTemplate: { message: `Password is ${password} and nothing else.` },
    };
    const ctx = makeCtx(config);
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);

    expect(String(sentAgentParams().message)).toContain(password);

    const meta = recordedMeta(ctx);
    expect(meta.prompt).toContain("Password is [redacted len=");
    expect(meta.prompt).not.toContain("alpha");
    expect(meta.prompt).not.toContain("bravo");
    expect(meta.prompt).not.toContain(`Bearer ${password}`);
  });

  it("masks the JSON-escaped form of a secret containing a quote or backslash", async () => {
    const headerValue = 'inv"quoted\\secretvalue';
    const escaped = JSON.stringify(headerValue).slice(1, -1);
    const config = {
      url: "ws://127.0.0.1:9999",
      timeoutSec: 5,
      disableDeviceAuth: true,
      headers: { "x-openclaw-header-secret": headerValue },
      payloadTemplate: { message: `Serialized context: ${JSON.stringify({ header: headerValue })}` },
    };
    const ctx = makeCtx(config);
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);

    // The gateway still receives the raw message with the escaped secret.
    expect(String(sentAgentParams().message)).toContain(escaped);

    const meta = recordedMeta(ctx);
    expect(meta.prompt).toContain("[redacted len=");
    expect(meta.prompt).not.toContain("quoted");
    expect(meta.prompt).not.toContain("secretvalue");
    expect(meta.prompt).not.toContain(escaped);
  });
});

describe("configured secrets echoed back by the gateway", () => {
  const password = "invented-echo-secret-value";
  const config = { url: "ws://127.0.0.1:9999", timeoutSec: 5, disableDeviceAuth: true, password };
  const everything = (ctx: AdapterExecutionContext, result: unknown) =>
    JSON.stringify([
      result,
      (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls,
      (ctx.onMeta as ReturnType<typeof vi.fn>).mock.calls,
    ]);

  afterEach(() => {
    wsMock.agentPayload = null;
    wsMock.agentEvent = null;
  });
  const logged = (ctx: AdapterExecutionContext) =>
    (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[1])).join("");

  it("are masked in event logs and in the recorded context", async () => {
    wsMock.agentEvent = { delta: `echo ${password}` };
    const ctx = makeCtx(config);
    ctx.context.note = `operator pasted ${password}`;
    await execute(ctx);
    expect(logged(ctx)).toContain("[openclaw-gateway:event]");
    expect(logged(ctx)).not.toContain(password);
    expect(JSON.stringify((ctx.onMeta as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(password);
  });

  it("keeps event lines readable and leaves prose about bearer tokens alone", async () => {
    wsMock.agentEvent = { delta: "Send Authorization: Bearer abc123" };
    const ctx = makeCtx(config);
    await execute(ctx);
    const line = logged(ctx).split("\n").find((entry) => entry.includes("[openclaw-gateway:event]"))!;
    expect(JSON.parse(line.slice(line.indexOf("data=") + 5))).toEqual({ delta: "Send Authorization: Bearer abc123" });
  });

  it("are masked before a long value is shortened for the log", async () => {
    const long = "ZZTOPSECRET-abcdefghijklmnopqrstuvwxyz-0123456789";
    const ctx = makeCtx({ ...config, password: long, payloadTemplate: { message: `${"x".repeat(300)} ${long}` } });
    await execute(ctx);
    expect(logged(ctx)).not.toContain("ZZTOPSECRET");
  });

  it("keep a fingerprint of the real token in the header log", async () => {
    const fingerprint = async (token: string) => {
      const ctx = makeCtx({ ...config, headers: { "x-openclaw-token": token } });
      await execute(ctx);
      expect(logged(ctx)).not.toContain(token);
      return /outbound headers.*"x-openclaw-token":"[^"]*sha256=([0-9a-f]+)/.exec(logged(ctx))?.[1];
    };
    const first = await fingerprint("invented-token-aaaa");
    expect(first).toBeDefined();
    expect(await fingerprint("invented-token-bbbb")).not.toBe(first);
  });

  it("are masked when a padded header value comes back trimmed, or as an object key", async () => {
    const value = "padded-header-secret-value";
    wsMock.agentPayload = { status: "error", runId: "run-123", summary: `got ${value}`, [password]: 1 };
    const ctx = makeCtx({ ...config, headers: { "x-gateway-pass": `  ${value}  ` } });
    const result = await execute(ctx);
    expect(everything(ctx, result)).not.toContain(value);
    expect(everything(ctx, result)).not.toContain(password);
  });

  it("do not include the default session key or short ordinary header values", async () => {
    wsMock.agentPayload = { status: "error", runId: "run-123", summary: "Fixed the paperclip API on openclaw" };
    const ctx = makeCtx({ ...config, sessionKeyStrategy: "fixed", headers: { "x-route": "openclaw" } });
    const result = await execute(ctx);
    expect(result.errorMessage).toBe("Fixed the paperclip API on openclaw");
    expect(result.errorCode).toBe("openclaw_gateway_agent_error");
  });

  it.each([
    ["an error", { status: "error", runId: "run-123", summary: `bad password ${password}` }],
    ["a result", { status: "ok", runId: "run-123", result: { text: `your password is ${password}` } }],
  ])("are masked on every output path of %s", async (_name, payload) => {
    wsMock.agentPayload = payload;
    const ctx = makeCtx(config);
    const result = await execute(ctx);
    expect(everything(ctx, result)).toContain("[redacted len=");
    expect(everything(ctx, result)).not.toContain(password);
  });
});

describe("resolveClaimedApiKeyPath", () => {
  const DEFAULT_PATH = "~/.openclaw/workspace/paperclip-claimed-api-key.json";

  it("returns the configured per-agent path when set", () => {
    expect(
      resolveClaimedApiKeyPath("~/.openclaw/workspace/paperclip-keys/happy.json"),
    ).toBe("~/.openclaw/workspace/paperclip-keys/happy.json");
  });

  it("falls back to the shared default when value is empty", () => {
    expect(resolveClaimedApiKeyPath("")).toBe(DEFAULT_PATH);
    expect(resolveClaimedApiKeyPath("   ")).toBe(DEFAULT_PATH);
  });

  it("falls back to the shared default when value is missing", () => {
    expect(resolveClaimedApiKeyPath(undefined)).toBe(DEFAULT_PATH);
    expect(resolveClaimedApiKeyPath(null)).toBe(DEFAULT_PATH);
  });

  it("falls back to the shared default when value is not a string", () => {
    expect(resolveClaimedApiKeyPath(42)).toBe(DEFAULT_PATH);
    expect(resolveClaimedApiKeyPath({})).toBe(DEFAULT_PATH);
  });
});
