// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueEffortRow } from "./IssueEffortRow";
import type { TaskEstimate, TaskEstimatesResponse } from "../../api/taskEstimates";

const mockApi = vi.hoisted(() => ({ get: vi.fn(), saveManual: vi.fn(), saveActual: vi.fn(), generate: vi.fn() }));
vi.mock("../../api/taskEstimates", () => ({ taskEstimatesApi: mockApi }));

const manualEstimate: TaskEstimate = {
  id: "est-manual", source: "manual", status: "active", humanLowMinutes: 480, humanLikelyMinutes: 720,
  humanHighMinutes: 1440, agentLowMinutes: 120, agentHighMinutes: 300, confidence: "low",
  reasons: null, inputsUsed: null,
};
const historyEstimate: TaskEstimate = {
  id: "est-history", source: "history", status: "active", humanLowMinutes: 1440, humanLikelyMinutes: 2880,
  humanHighMinutes: 4320, agentLowMinutes: null, agentHighMinutes: null, confidence: "medium",
  reasons: ["Based on 8 similar finished tasks (same project)"], inputsUsed: { group: "project", sampleSize: 8 },
};
const failedEstimate: TaskEstimate = {
  id: "est-failed", source: "history", status: "failed", humanLowMinutes: null, humanLikelyMinutes: null,
  humanHighMinutes: null, agentLowMinutes: null, agentHighMinutes: null, confidence: null,
  reasons: ["Not enough history (4 tasks)"], inputsUsed: { group: null, sampleSize: 4 },
};

function response(overrides: Partial<TaskEstimatesResponse> = {}): TaskEstimatesResponse {
  return { estimates: [], effective: null, actual: null, ...overrides };
}

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => { result = callback(); });
  await result;
}

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function waitFor(assertion: () => void, attempts = 20) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { assertion(); return; } catch (error) { lastError = error; await flush(); }
  }
  throw lastError;
}

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("IssueEffortRow", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    mockApi.saveManual.mockResolvedValue({});
    mockApi.saveActual.mockResolvedValue({ actual: { id: "actual-1", humanMinutes: 720 } });
  });

  afterEach(async () => {
    if (root) { const current = root; await act(async () => current.unmount()); root = null; }
    container.remove();
  });

  async function render(props: { status?: string; enabled?: boolean; issueId?: string } = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root ??= createRoot(container);
    const current = root;
    await act(async () => current.render(
      <QueryClientProvider client={queryClient}>
        <IssueEffortRow companyId="company-1" issueId={props.issueId ?? "issue-1"} status={props.status ?? "in_progress"} enabled={props.enabled ?? true} />
      </QueryClientProvider>,
    ));
  }

  function button(name: string) {
    return Array.from(container.querySelectorAll("button"))
      .find((candidate) => candidate.textContent?.trim() === name) as HTMLButtonElement | undefined;
  }

  it("shows no estimate yet when nothing is saved", async () => {
    mockApi.get.mockResolvedValue(response());
    await render();
    await waitFor(() => expect(container.textContent).toContain("No estimate yet"));
    expect(container.textContent).not.toContain("man-days, likely");
  });

  it("shows the range, likely value and confidence in man-days (720 minutes is 1.5)", async () => {
    mockApi.get.mockResolvedValue(response({ estimates: [manualEstimate], effective: manualEstimate }));
    await render();
    await waitFor(() => expect(container.textContent).toContain("1–3 man-days, likely 1.5"));
    expect(container.textContent).toContain("Confidence: low");
    expect(container.textContent).toContain("Agent run time: 2–5 h");
  });

  it("keeps the manual estimate when a newer estimate arrives later", async () => {
    mockApi.get.mockResolvedValue(response({ estimates: [historyEstimate, manualEstimate], effective: manualEstimate }));
    await render();
    await waitFor(() => expect(container.textContent).toContain("1–3 man-days, likely 1.5"));
    expect(container.textContent).not.toContain("3–9 man-days");
  });

  it("saves my own manual range as minutes and refuses an invalid range", async () => {
    mockApi.get.mockResolvedValue(response());
    await render();
    await waitFor(() => expect(container.textContent).toContain("No estimate yet"));
    await act(async () => button("Set my own")!.click());
    const inputs = Array.from(container.querySelectorAll("input"));
    expect(inputs.map((input) => input.getAttribute("aria-label"))).toEqual(["Low", "Likely", "High"]);
    await act(async () => { setInput(inputs[0]!, "3"); setInput(inputs[1]!, "1.5"); setInput(inputs[2]!, "1"); });
    await act(async () => button("Save")!.click());
    expect(container.textContent).toContain("Enter man-days");
    expect(mockApi.saveManual).not.toHaveBeenCalled();
    await act(async () => { setInput(inputs[0]!, "1"); setInput(inputs[2]!, "3"); });
    await act(async () => button("Save")!.click());
    await waitFor(() => expect(mockApi.saveManual).toHaveBeenCalledWith("company-1", "issue-1", {
      humanLowMinutes: 480, humanLikelyMinutes: 720, humanHighMinutes: 1440,
    }));
  });

  it("offers Actual effort only on a done task and saves one optional number", async () => {
    mockApi.get.mockResolvedValue(response());
    await render({ status: "in_progress" });
    await waitFor(() => expect(container.textContent).toContain("No estimate yet"));
    expect(container.querySelector('input[aria-label="Actual effort"]')).toBeNull();
    await act(async () => root!.unmount());
    root = null;
    await render({ status: "done" });
    const actualInput = container.querySelector('input[aria-label="Actual effort"]') as HTMLInputElement;
    expect(actualInput).not.toBeNull();
    await act(async () => setInput(actualInput, "1.5"));
    await act(async () => button("Save actual effort")!.click());
    await waitFor(() => expect(mockApi.saveActual).toHaveBeenCalledWith("company-1", "issue-1", { humanMinutes: 720 }));
  });

  it("does not save actual effort until the number is edited", async () => {
    mockApi.get.mockResolvedValue(response({ actual: { id: "actual-1", humanMinutes: 30 } }));
    await render({ status: "done" });
    const input = () => container.querySelector('input[aria-label="Actual effort"]') as HTMLInputElement;
    await waitFor(() => expect(input().value).toBe("0.06"));
    expect(button("Save actual effort")!.disabled).toBe(true);
    await act(async () => button("Save actual effort")!.click());
    expect(mockApi.saveActual).not.toHaveBeenCalled();
  });

  it("clears drafts when the task changes so Save targets the new task", async () => {
    mockApi.get.mockResolvedValue(response());
    await render({ issueId: "issue-1", status: "done" });
    await waitFor(() => expect(container.textContent).toContain("No estimate yet"));
    await act(async () => button("Set my own")!.click());
    const low = container.querySelector('input[aria-label="Low"]') as HTMLInputElement;
    const actual = container.querySelector('input[aria-label="Actual effort"]') as HTMLInputElement;
    await act(async () => { setInput(low, "3"); setInput(actual, "2"); });
    await render({ issueId: "issue-2", status: "done" });
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith("company-1", "issue-2"));
    expect(container.querySelector('input[aria-label="Low"]')).toBeNull();
    expect(actual.value).toBe("");
  });

  it("shows a load error instead of an empty estimate and retries", async () => {
    mockApi.get.mockRejectedValueOnce(new Error("boom")).mockResolvedValue(response());
    await render();
    await waitFor(() => expect(container.textContent).toContain("Could not load effort."));
    expect(container.textContent).not.toContain("No estimate yet");
    await act(async () => button("Retry")!.click());
    await waitFor(() => expect(container.textContent).toContain("No estimate yet"));
  });

  it("calls generate from the Estimate button and shows the returned range in man-days", async () => {
    mockApi.get.mockResolvedValueOnce(response()).mockResolvedValue(response({ estimates: [historyEstimate], effective: historyEstimate }));
    mockApi.generate.mockResolvedValue({ estimate: historyEstimate, effective: historyEstimate });
    await render();
    await waitFor(() => expect(container.textContent).toContain("No estimate yet"));
    await act(async () => button("Estimate")!.click());
    await waitFor(() => expect(mockApi.generate).toHaveBeenCalledWith("company-1", "issue-1"));
    await waitFor(() => expect(container.textContent).toContain("3–9 man-days, likely 6"));
    expect(container.textContent).toContain("Confidence: medium");
    expect(container.textContent).toContain("Experimental");
  });

  it("shows the reasons of a failed estimate and keeps showing the last effective estimate", async () => {
    mockApi.get.mockResolvedValue(response({ estimates: [failedEstimate, manualEstimate], effective: manualEstimate }));
    await render();
    await waitFor(() => expect(container.textContent).toContain("1–3 man-days, likely 1.5"));
    expect(container.textContent).toContain("Not enough history (4 tasks)");
    expect(container.textContent).toContain("Agent run time: 2–5 h");
  });

  it("shows up to three reasons and the number of similar tasks under Why", async () => {
    const explained: TaskEstimate = {
      ...historyEstimate,
      reasons: ["Reason one", "Reason two", "Reason three", "Reason four"],
      inputsUsed: { group: "project", sampleSize: 7, inputs: ["who"] },
    };
    mockApi.get.mockResolvedValue(response({ estimates: [explained], effective: explained }));
    await render();
    await waitFor(() => expect(container.textContent).toContain("3–9 man-days, likely 6"));
    expect(container.textContent).not.toContain("Reason one");
    await act(async () => button("Why")!.click());
    expect(container.textContent).toContain("Reason one");
    expect(container.textContent).toContain("Reason two");
    expect(container.textContent).toContain("Reason three");
    expect(container.textContent).not.toContain("Reason four");
    expect(container.textContent).toContain("Similar tasks: 7");
    await act(async () => button("Why")!.click());
    expect(container.textContent).not.toContain("Reason one");
  });

  it("shows nothing and makes no request while the flag is off", async () => {
    await render({ enabled: false });
    await flush();
    expect(container.textContent).toBe("");
    expect(container.querySelector("[data-property-row]")).toBeNull();
    expect(mockApi.get).not.toHaveBeenCalled();
    expect(mockApi.generate).not.toHaveBeenCalled();
  });
});
