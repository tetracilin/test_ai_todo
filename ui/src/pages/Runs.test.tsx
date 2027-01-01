// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, HeartbeatRun, Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Runs } from "./Runs";

const routerMock = vi.hoisted(() => ({ search: new URLSearchParams() }));
vi.mock("@/lib/router", async () => {
  const React = await import("react");
  return {
    Link: ({ children, to, ...props }: { children: ReactNode; to: string }) => <a href={to} {...props}>{children}</a>,
    useSearchParams: () => {
      const [search, setSearch] = React.useState(() => routerMock.search);
      const setSearchParams = (update: URLSearchParams | ((current: URLSearchParams) => URLSearchParams)) => {
        routerMock.search = typeof update === "function" ? update(routerMock.search) : update;
        setSearch(routerMock.search);
      };
      return [search, setSearchParams];
    },
  };
});

const apiMocks = vi.hoisted(() => ({ heartbeatList: vi.fn(), agentsList: vi.fn(), issuesList: vi.fn() }));
vi.mock("../api/heartbeats", () => ({ heartbeatsApi: { list: apiMocks.heartbeatList } }));
vi.mock("../api/agents", () => ({ agentsApi: { list: apiMocks.agentsList } }));
vi.mock("../api/issues", () => ({ issuesApi: { list: apiMocks.issuesList } }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));

const AGENTS = [{ id: "agent-1", name: "Ada" }, { id: "agent-2", name: "Grace" }] as Agent[];
const ISSUES = [{ id: "issue-1", identifier: "PAP-7", title: "Fix the thing" }] as Issue[];

function makeRun(overrides: Partial<HeartbeatRun> = {}): HeartbeatRun {
  return {
    id: "run-1", companyId: "company-1", agentId: "agent-1", status: "failed",
    startedAt: "2026-12-30T10:00:00.000Z", finishedAt: "2026-12-30T10:01:30.000Z",
    createdAt: "2026-12-30T10:00:00.000Z",
    usageJson: { inputTokens: 1200, outputTokens: 300, costUsd: 0.0123 },
    resultJson: null, error: "boom", contextSnapshot: { issueId: "issue-1" },
    ...overrides,
  } as HeartbeatRun;
}

function formatLocalDateTime(iso: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

async function flushReact() {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  flushSync(() => {});
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Runs page", () => {
  let container: HTMLDivElement;
  let lastQueryClient: QueryClient;

  async function renderRuns() {
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    lastQueryClient = queryClient;
    flushSync(() => {
      root.render(<QueryClientProvider client={queryClient}><Runs /></QueryClientProvider>);
    });
    await flushReact();
    return root;
  }

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    routerMock.search = new URLSearchParams();
    apiMocks.heartbeatList.mockResolvedValue([makeRun()]);
    apiMocks.agentsList.mockResolvedValue(AGENTS);
    apiMocks.issuesList.mockResolvedValue(ISSUES);
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });
  it("shows runs with agent, issue, metrics and row link, and '-' for missing values", async () => {
    apiMocks.heartbeatList.mockResolvedValue([
      makeRun(),
      makeRun({ id: "run-2", startedAt: null, finishedAt: null, usageJson: null, contextSnapshot: null }),
    ]);
    const root = await renderRuns();
    const row = container.querySelector('a[href="/agents/agent-1/runs/run-1"]');
    for (const expected of [
      "Ada",
      "failed",
      "PAP-7",
      formatLocalDateTime("2026-12-30T10:00:00.000Z"),
      "1m 30s",
      "$0.0123",
    ]) {
      expect(row?.textContent).toContain(expected);
    }
    expect(apiMocks.heartbeatList).toHaveBeenCalledWith("company-1", undefined, 100, {});
    const bare = container.querySelector('a[href="/agents/agent-1/runs/run-2"]');
    expect(bare?.textContent).not.toContain("PAP-7");
    expect(bare?.textContent?.endsWith("-")).toBe(true);
    flushSync(() => root.unmount());
  });
  it("keeps the agent, status and errors-only filters in the URL and the query", async () => {
    routerMock.search = new URLSearchParams("agentId=agent-2&status=succeeded");
    const root = await renderRuns();
    expect(apiMocks.heartbeatList).toHaveBeenCalledWith("company-1", "agent-2", 100, { status: ["succeeded"] });
    const agentSelect = container.querySelector('select[aria-label="Filter by agent"]') as HTMLSelectElement;
    const statusSelect = container.querySelector('select[aria-label="Filter by status"]') as HTMLSelectElement;
    const errorsToggle = container.querySelector('input[type="checkbox"]') as HTMLInputElement;

    agentSelect.value = "agent-1";
    flushSync(() => agentSelect.dispatchEvent(new Event("change", { bubbles: true })));
    expect(routerMock.search.get("agentId")).toBe("agent-1");

    flushSync(() => errorsToggle.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flushReact();
    expect(routerMock.search.get("errors")).toBe("1");
    expect(routerMock.search.get("status")).toBeNull();
    expect(apiMocks.heartbeatList).toHaveBeenLastCalledWith("company-1", "agent-1", 100, { status: ["failed", "timed_out"] });
    expect(statusSelect.disabled).toBe(true);
    flushSync(() => root.unmount());
  });
  it("keeps the adapter and model filters in the URL and the query", async () => {
    apiMocks.agentsList.mockResolvedValue([
      { id: "agent-1", name: "Ada", adapterType: "codex_local" },
      { id: "agent-2", name: "Grace", adapterType: "claude_local" },
    ] as Agent[]);
    apiMocks.heartbeatList.mockResolvedValue([makeRun({ usageJson: { model: "gpt-5", costUsd: 1 } })]);
    routerMock.search = new URLSearchParams("adapterType=codex_local&model=gpt-5&from=2026-12-01");
    const root = await renderRuns();
    expect(apiMocks.heartbeatList).toHaveBeenCalledWith("company-1", undefined, 100, {
      adapterType: "codex_local", model: "gpt-5", from: new Date(2026, 11, 1, 0, 0, 0, 0).toISOString(),
    });
    const adapterSelect = container.querySelector('select[aria-label="Filter by adapter"]') as HTMLSelectElement;
    adapterSelect.value = "claude_local";
    flushSync(() => adapterSelect.dispatchEvent(new Event("change", { bubbles: true })));
    expect(routerMock.search.get("adapterType")).toBe("claude_local");
    const modelSelect = container.querySelector('select[aria-label="Filter by model"]') as HTMLSelectElement;
    modelSelect.value = "";
    flushSync(() => modelSelect.dispatchEvent(new Event("change", { bubbles: true })));
    expect(routerMock.search.get("model")).toBeNull();
    flushSync(() => root.unmount());
  });
  it("sorts by cost and duration in both directions with missing values last", async () => {
    apiMocks.heartbeatList.mockResolvedValue([
      makeRun({ id: "cheap", usageJson: { costUsd: 1 }, finishedAt: new Date("2026-12-30T10:00:10.000Z") }),
      makeRun({ id: "none", usageJson: null, finishedAt: null }),
      makeRun({ id: "dear", usageJson: { costUsd: 5 }, finishedAt: new Date("2026-12-30T10:05:00.000Z") }),
    ]);
    const order = () => Array.from(container.querySelectorAll("li a")).map((a) => a.getAttribute("href")?.split("/").pop());
    for (const [sort, dir, expected] of [
      ["cost", "asc", ["cheap", "dear", "none"]],
      ["cost", "desc", ["dear", "cheap", "none"]],
      ["duration", "asc", ["cheap", "dear", "none"]],
      ["duration", "desc", ["dear", "cheap", "none"]],
    ] as const) {
      routerMock.search = new URLSearchParams(`sort=${sort}&dir=${dir}`);
      const root = await renderRuns();
      expect(order()).toEqual(expected);
      flushSync(() => root.unmount());
    }
  });
  it("keeps the task and dates in the address and sends local-day ISO times with a cache key that includes them", async () => {
    const root = await renderRuns();
    const taskSelect = container.querySelector('select[aria-label="Filter by task"]') as HTMLSelectElement;
    const fromInput = container.querySelector('input[aria-label="Filter from date"]') as HTMLInputElement;
    const toInput = container.querySelector('input[aria-label="Filter to date"]') as HTMLInputElement;
    expect(taskSelect.textContent).toContain("PAP-7 Fix the thing");

    taskSelect.value = "issue-1";
    flushSync(() => taskSelect.dispatchEvent(new Event("change", { bubbles: true })));
    flushSync(() => setInputValue(fromInput, "2026-12-29"));
    flushSync(() => setInputValue(toInput, "2026-12-30"));
    await flushReact();

    expect(routerMock.search.get("issueId")).toBe("issue-1");
    expect(routerMock.search.get("from")).toBe("2026-12-29");
    expect(routerMock.search.get("to")).toBe("2026-12-30");
    // Full ISO times in the viewer's own time zone, never a bare date.
    const fromIso = new Date(2026, 11, 29, 0, 0, 0, 0).toISOString();
    const toIso = new Date(2026, 11, 30, 23, 59, 59, 999).toISOString();
    expect(apiMocks.heartbeatList).toHaveBeenLastCalledWith("company-1", undefined, 100, {
      issueId: "issue-1",
      from: fromIso,
      to: toIso,
    });
    const cacheKeys = lastQueryClient.getQueryCache().getAll().map((query) => JSON.stringify(query.queryKey));
    expect(cacheKeys.some((key) => key.includes(fromIso) && key.includes(toIso) && key.includes('"issue-1"'))).toBe(true);
    flushSync(() => root.unmount());
  });
  it("reads the task and dates back from the address", async () => {
    routerMock.search = new URLSearchParams("issueId=issue-1&from=2026-12-29&to=2026-12-30");
    const root = await renderRuns();
    expect((container.querySelector('select[aria-label="Filter by task"]') as HTMLSelectElement).value).toBe("issue-1");
    expect((container.querySelector('input[aria-label="Filter from date"]') as HTMLInputElement).value).toBe("2026-12-29");
    expect((container.querySelector('input[aria-label="Filter to date"]') as HTMLInputElement).value).toBe("2026-12-30");
    expect(apiMocks.heartbeatList).toHaveBeenCalledWith("company-1", undefined, 100, {
      issueId: "issue-1",
      from: new Date(2026, 11, 29, 0, 0, 0, 0).toISOString(),
      to: new Date(2026, 11, 30, 23, 59, 59, 999).toISOString(),
    });
    flushSync(() => root.unmount());
  });
  it("refuses a To date before the From date without sending a request", async () => {
    routerMock.search = new URLSearchParams("from=2026-12-30&to=2026-12-29");
    const root = await renderRuns();
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("The To date is before the From date.");
    expect(apiMocks.heartbeatList).not.toHaveBeenCalled();
    expect(container.querySelector("ul")).toBeNull();
    flushSync(() => root.unmount());
  });
  it("says no runs match when a task or date filter matches nothing", async () => {
    apiMocks.heartbeatList.mockResolvedValue([]);
    routerMock.search = new URLSearchParams("issueId=issue-1");
    const root = await renderRuns();
    expect(container.textContent).toContain("No runs found");
    expect(container.textContent).toContain("No runs match these filters.");
    flushSync(() => root.unmount());
  });
  it("shows the empty state when there are no runs", async () => {
    apiMocks.heartbeatList.mockResolvedValue([]);
    const root = await renderRuns();
    expect(container.textContent).toContain("No runs found");
    expect(container.querySelector("ul")).toBeNull();
    flushSync(() => root.unmount());
  });
  it("names the failed lookups but still lists runs with short ids", async () => {
    apiMocks.agentsList.mockRejectedValue(new Error("agents down"));
    apiMocks.issuesList.mockRejectedValue(new Error("issues down"));
    const root = await renderRuns();
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("agents and issues");
    const row = container.querySelector('a[href="/agents/agent-1/runs/run-1"]');
    expect(row?.textContent).toContain("agent-1");
    expect(row?.textContent).toContain("issue-1");
    flushSync(() => root.unmount());
  });
  it("shows the runs error state when the run list fails", async () => {
    apiMocks.heartbeatList.mockRejectedValue(new Error("runs down"));
    const root = await renderRuns();
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Could not load runs.");
    expect(alert?.textContent).toContain("runs down");
    expect(container.querySelector("ul")).toBeNull();
    flushSync(() => root.unmount());
  });
});
