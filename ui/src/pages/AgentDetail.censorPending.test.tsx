// @vitest-environment jsdom
// Home-path usernames stay hidden until the instance settings say otherwise (PR #349 class).
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { HeartbeatRun } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
import { LogViewer } from "./AgentDetail";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const line = JSON.stringify({ ts: "2027-01-01T00:00:00Z", stream: "stdout", chunk: "saved to /home/alice/report.txt\n" });

vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    events: vi.fn(async () => []),
    workspaceOperations: vi.fn(async () => []),
    log: vi.fn(async () => ({ runId: "run-1", content: `${line}\n` })),
    workspaceOperationLog: vi.fn(async () => ({ runId: "op-1", content: "" })),
  },
}));
vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: { getGeneral: vi.fn(() => new Promise(() => {})) },
}));
vi.mock("../api/tools", () => ({ toolsApi: { getRunDecisionLookup: vi.fn(async () => ({ decisions: [] })) } }));

describe("LogViewer while settings load", () => {
  it("does not show a home-path username before the settings answer", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const run = { id: "run-1", companyId: "company-1", agentId: "agent-1", status: "succeeded", logRef: "log-1", stderrExcerpt: null } as HeartbeatRun;
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <LogViewer run={run} adapterType="process" />
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 50 && !container.textContent?.includes("report.txt"); i += 1) {
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 10));
      });
    }
    expect(container.textContent).toContain("report.txt");
    expect(container.textContent).not.toContain("alice");
    act(() => root.unmount());
    container.remove();
  });
});
