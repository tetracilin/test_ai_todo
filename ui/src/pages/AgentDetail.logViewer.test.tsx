// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { HeartbeatRun, HeartbeatRunEvent } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogViewer, mergeEventsBySeqCapped } from "./AgentDetail";
import { MAX_LIVE_EVENTS } from "../lib/live-log-buffer";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mockHeartbeatsApi = vi.hoisted(() => ({
  events: vi.fn(),
  workspaceOperations: vi.fn(async () => []),
  log: vi.fn(async () => ({ runId: "run-1", content: "" })),
  workspaceOperationLog: vi.fn(async () => ({ runId: "op-1", content: "" })),
}));

const mockToolsApi = vi.hoisted(() => ({
  getRunDecisionLookup: vi.fn(async () => ({ decisions: [] })),
}));

vi.mock("../api/heartbeats", () => ({ heartbeatsApi: mockHeartbeatsApi }));
vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: { getGeneral: vi.fn(async () => ({ censorUsernameInLogs: false })) },
}));
vi.mock("../api/tools", () => ({ toolsApi: mockToolsApi }));

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

async function waitFor<T>(assertion: () => T): Promise<T> {
  const deadline = Date.now() + 5_000;
  let lastError: unknown;
  do {
    try {
      return assertion();
    } catch (error) {
      lastError = error;
      await flushReact();
    }
  } while (Date.now() < deadline);
  throw lastError;
}

function makeRun(overrides: Partial<HeartbeatRun> = {}): HeartbeatRun {
  return {
    id: "run-1",
    companyId: "company-1",
    agentId: "agent-1",
    status: "succeeded",
    logRef: null,
    stderrExcerpt: null,
    ...overrides,
  } as HeartbeatRun;
}

function makeEvent(
  seq: number,
  eventType: string,
  payload: Record<string, unknown>,
  message: string | null = null,
): HeartbeatRunEvent {
  return {
    id: seq,
    companyId: "company-1",
    runId: "run-1",
    agentId: "agent-1",
    seq,
    eventType,
    stream: null,
    level: null,
    color: null,
    message,
    payload,
    createdAt: new Date(),
  } as HeartbeatRunEvent;
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send() {}

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitMessage(data: string) {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
}

describe("LogViewer prompt state", () => {
  let container: HTMLDivElement;
  let root: Root | null;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = null;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    mockHeartbeatsApi.events.mockReset();
    mockHeartbeatsApi.workspaceOperations.mockClear();
    mockHeartbeatsApi.log.mockClear();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = null;
    queryClient.clear();
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  async function renderLogViewer(run: HeartbeatRun = makeRun()) {
    if (!root) root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <LogViewer run={run} adapterType="codex_local" />
        </QueryClientProvider>,
      );
    });
  }

  it("shows Loading prompt... while the first events request is running", async () => {
    mockHeartbeatsApi.events.mockReturnValue(new Promise(() => {}));
    await renderLogViewer();
    await flushReact();

    expect(container.textContent).toContain("Loading prompt...");
    expect(container.textContent).not.toContain("Prompt: not captured for this adapter");
    expect(container.textContent).not.toContain("No log events.");
  });

  it("shows an error with a Retry control that repeats the events request", async () => {
    mockHeartbeatsApi.events.mockRejectedValueOnce(new Error("boom"));
    await renderLogViewer();

    await waitFor(() => expect(container.textContent).toContain("Could not load the prompt"));
    expect(container.textContent).not.toContain("Prompt: not captured for this adapter");

    mockHeartbeatsApi.events.mockResolvedValueOnce([]);
    const retry = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Retry"),
    );
    expect(retry).toBeTruthy();

    await act(async () => {
      retry?.click();
    });

    await waitFor(() => expect(container.textContent).toContain("Prompt: not captured for this adapter"));
    expect(mockHeartbeatsApi.events).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("Could not load the prompt");
  });

  it("says the prompt was not captured once the loaded events hold no prompt", async () => {
    mockHeartbeatsApi.events.mockResolvedValue([]);
    await renderLogViewer();

    await waitFor(() => expect(container.textContent).toContain("Prompt: not captured for this adapter"));
    expect(container.textContent).not.toContain("Loading prompt...");
    expect(container.textContent).not.toContain("Could not load the prompt");
    expect(container.textContent).toContain("No log events.");
  });

  it("says the prompt was not captured on the transcript view when events hold no invoke payload", async () => {
    mockHeartbeatsApi.events.mockResolvedValue([makeEvent(1, "adapter.stdout", { text: "hello" })]);
    await renderLogViewer();

    await waitFor(() => expect(container.textContent).toContain("Transcript"));
    expect(container.textContent).toContain("Prompt: not captured for this adapter");
    expect(container.textContent).not.toContain("Loading prompt...");
  });

  async function renderLogWithFailingToolCalls(count: number) {
    const lines: string[] = [];
    for (let index = 0; index < count; index += 1) {
      lines.push(JSON.stringify({
        ts: `2026-04-08T12:00:0${index}.000Z`,
        stream: "stdout",
        chunk: JSON.stringify({
          type: "item.started",
          item: { id: `call-${index}`, type: "tool_use", name: "search", input: { query: "secret-input" } },
        }) + "\n",
      }));
      lines.push(JSON.stringify({
        ts: `2026-04-08T12:00:0${index}.500Z`,
        stream: "stdout",
        chunk: JSON.stringify({
          type: "item.completed",
          item: {
            id: `call-${index}`,
            type: "tool_use",
            name: "search",
            status: "error",
            content: "secret-error-detail",
          },
        }) + "\n",
      }));
    }
    mockHeartbeatsApi.events.mockResolvedValue([]);
    mockHeartbeatsApi.log.mockResolvedValue({ runId: "run-1", content: lines.join("\n") });
    await renderLogViewer(makeRun({ logRef: "logs/run-1.log" }));
  }

  it("shows no repeated-failure warning for 4 identical failing tool calls", async () => {
    await renderLogWithFailingToolCalls(4);

    await waitFor(() => expect(container.textContent).toContain("Transcript"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("warns above the transcript when 5 identical tool calls fail, without input or error text", async () => {
    await renderLogWithFailingToolCalls(5);

    await waitFor(() => {
      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("search");
      expect(alert?.textContent).toContain("5");
    });
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).not.toContain("secret-input");
    expect(alert.textContent).not.toContain("secret-error-detail");
    const transcriptHeading = Array.from(container.querySelectorAll("span")).find((span) =>
      span.textContent?.startsWith("Transcript ("),
    );
    expect(transcriptHeading).toBeTruthy();
    expect(alert.compareDocumentPosition(transcriptHeading!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps a live event that arrives between the first load and a refetch", async () => {
    const originalWebSocket = globalThis.WebSocket;
    FakeWebSocket.instances = [];
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    try {
      const e1 = makeEvent(1, "adapter.stdout", { text: "one" }, "msg-1");
      const e2 = makeEvent(2, "adapter.stdout", { text: "two" }, "msg-2");
      const e4 = makeEvent(4, "adapter.stdout", { text: "four" }, "msg-4");
      let loadCount = 0;
      mockHeartbeatsApi.events.mockImplementation(async (_runId: string, afterSeq: number) => {
        if (afterSeq > 0) return [];
        loadCount += 1;
        return loadCount === 1 ? [e1, e2] : [e1, e2, e4];
      });

      await renderLogViewer(makeRun({ status: "running" }));
      await waitFor(() => expect(container.textContent).toContain("Events (2)"));

      const socket = FakeWebSocket.instances[0];
      expect(socket).toBeTruthy();
      await act(async () => {
        socket.emitMessage(
          JSON.stringify({
            type: "heartbeat.run.event",
            companyId: "company-1",
            createdAt: new Date().toISOString(),
            payload: {
              runId: "run-1",
              seq: 3,
              eventType: "adapter.stdout",
              message: "msg-3",
            },
          }),
        );
      });
      await waitFor(() => expect(container.textContent).toContain("Events (3)"));

      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ["run-events", "run-1"] });
      });
      await flushReact();

      await waitFor(() => expect(container.textContent).toContain("Events (4)"));
      const text = container.textContent ?? "";
      expect(text).toContain("msg-1");
      expect(text).toContain("msg-2");
      expect(text).toContain("msg-3");
      expect(text).toContain("msg-4");
      expect(text.indexOf("msg-1")).toBeLessThan(text.indexOf("msg-2"));
      expect(text.indexOf("msg-2")).toBeLessThan(text.indexOf("msg-3"));
      expect(text.indexOf("msg-3")).toBeLessThan(text.indexOf("msg-4"));
    } finally {
      globalThis.WebSocket = originalWebSocket;
    }
  });

  it("shows no event of the previous run after switching runs", async () => {
    mockHeartbeatsApi.events.mockImplementation(async (runId: string) => {
      if (runId === "run-1") {
        return [makeEvent(7, "adapter.stdout", { text: "old" }, "msg-old")];
      }
      return [makeEvent(1, "adapter.stdout", { text: "new" }, "msg-new")];
    });

    await renderLogViewer(makeRun({ id: "run-1" }));
    await waitFor(() => expect(container.textContent).toContain("msg-old"));

    await renderLogViewer(makeRun({ id: "run-2" }));
    await waitFor(() => expect(container.textContent).toContain("msg-new"));
    expect(container.textContent).not.toContain("msg-old");
  });
});

describe("mergeEventsBySeqCapped", () => {
  it("merges, dedupes by seq and orders by seq", () => {
    const live = [{ seq: 3 }, { seq: 1 }];
    const loaded = [{ seq: 2 }, { seq: 3 }, { seq: 4 }];
    expect(mergeEventsBySeqCapped(live, loaded, 10).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it("keeps the newest MAX_LIVE_EVENTS entries", () => {
    const prev = Array.from({ length: MAX_LIVE_EVENTS - 1 }, (_, i) => ({ seq: i + 1 }));
    const additions = [{ seq: MAX_LIVE_EVENTS }, { seq: MAX_LIVE_EVENTS + 1 }];
    const merged = mergeEventsBySeqCapped(prev, additions, MAX_LIVE_EVENTS);
    expect(merged).toHaveLength(MAX_LIVE_EVENTS);
    expect(merged[0].seq).toBe(2);
    expect(merged[merged.length - 1].seq).toBe(MAX_LIVE_EVENTS + 1);
  });

  it("returns prev unchanged when there is nothing to add", () => {
    const prev = [{ seq: 1 }];
    expect(mergeEventsBySeqCapped(prev, [], 10)).toBe(prev);
  });
});
