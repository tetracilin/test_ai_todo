// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueScheduling } from "@paperclipai/shared";
import { IssueScheduleRow, isInsideSlot } from "./IssueScheduleRow";
import { formatSlotRange } from "../ScheduleAgendaGrid";

const mockApi = vi.hoisted(() => ({
  getIssueScheduling: vi.fn(),
  upsertIssueScheduling: vi.fn(),
  clearIssueScheduling: vi.fn(),
}));
vi.mock("../../api/scheduling", () => ({ schedulingApi: mockApi }));

function makeScheduling(start: Date, durationMinutes: number | null): IssueScheduling {
  const iso = start.toISOString();
  return {
    issueId: "issue-1", companyId: "company-1", scheduledAt: iso, deferUntil: null,
    scheduledDurationMinutes: durationMinutes, createdAt: iso, updatedAt: iso,
  };
}

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => { result = callback(); });
  await result;
}

async function waitFor(assertion: () => void, attempts = 20) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { assertion(); return; } catch (error) { lastError = error; await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); }
  }
  throw lastError;
}

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("IssueScheduleRow", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    mockApi.getIssueScheduling.mockResolvedValue({ scheduling: null });
    mockApi.clearIssueScheduling.mockResolvedValue({ deleted: true });
  });

  afterEach(async () => {
    if (root) { const current = root; await act(async () => current.unmount()); root = null; }
    container.remove();
  });

  async function render(canWrite = true) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root ??= createRoot(container);
    const current = root;
    await act(async () => current.render(
      <QueryClientProvider client={queryClient}>
        <IssueScheduleRow companyId="company-1" issueId="issue-1" canWrite={canWrite} />
      </QueryClientProvider>,
    ));
  }

  function button(name: string) {
    return Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === name);
  }
  function input(label: string) {
    return container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  }

  it("saves a start and end time and shows the slot 09:00 - 12:00", async () => {
    const start = new Date(2026, 0, 5, 9, 0);
    mockApi.upsertIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 180) });
    await render();
    await waitFor(() => expect(container.textContent).toContain("No schedule"));
    await act(async () => button("Schedule")!.click());
    expect(input("Start")).toBeTruthy();
    expect(input("End")).toBeTruthy();
    await act(async () => { setInput(input("Start"), "2026-01-05T09:00"); setInput(input("End"), "2026-01-05T12:00"); });
    await act(async () => button("Save")!.click());
    expect(mockApi.upsertIssueScheduling).toHaveBeenCalledWith("company-1", "issue-1", {
      scheduledAt: new Date("2026-01-05T09:00").toISOString(),
      scheduledDurationMinutes: 180,
    });
    await waitFor(() => expect(container.textContent).toContain("09:00 - 12:00"));
    expect(button("Save")).toBeUndefined();
  });

  it("refuses an end that is not after the start without calling the route", async () => {
    await render();
    await waitFor(() => expect(container.textContent).toContain("No schedule"));
    await act(async () => button("Schedule")!.click());
    await act(async () => { setInput(input("Start"), "2026-01-05T12:00"); setInput(input("End"), "2026-01-05T09:00"); });
    await act(async () => button("Save")!.click());
    await waitFor(() => expect(container.textContent).toContain("End must be after Start."));
    expect(mockApi.upsertIssueScheduling).not.toHaveBeenCalled();
  });

  it("shows a refusal by the server as text", async () => {
    mockApi.upsertIssueScheduling.mockRejectedValue(new Error("Scheduling is not allowed for this task."));
    await render();
    await waitFor(() => expect(container.textContent).toContain("No schedule"));
    await act(async () => button("Schedule")!.click());
    await act(async () => { setInput(input("Start"), "2026-01-05T09:00"); setInput(input("End"), "2026-01-05T10:00"); });
    await act(async () => button("Save")!.click());
    await waitFor(() => expect(container.textContent).toContain("Scheduling is not allowed for this task."));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Scheduling is not allowed for this task.");
  });

  it("marks Ongoing only while the current time is inside the slot", async () => {
    const insideStart = new Date(Date.now() - 30 * 60_000);
    mockApi.getIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(insideStart, 60) });
    await render();
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(insideStart, 60)));
    expect(container.querySelector('[data-testid="schedule-ongoing-badge"]')).not.toBeNull();

    await act(async () => root!.unmount());
    root = null;
    const outsideStart = new Date(Date.now() + 2 * 60 * 60_000);
    mockApi.getIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(outsideStart, 60) });
    await render();
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(outsideStart, 60)));
    expect(container.querySelector('[data-testid="schedule-ongoing-badge"]')).toBeNull();
    expect(isInsideSlot(outsideStart.getTime() + 60 * 60_000, outsideStart.getTime(), 60)).toBe(false);
  });

  it("changes and removes the slot", async () => {
    const start = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 60 * 60_000);
    mockApi.getIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 60) });
    mockApi.upsertIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 120) });
    await render();
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(start, 60)));
    await act(async () => button("Schedule")!.click());
    await waitFor(() => expect(input("End").value).not.toBe(""));
    const newEnd = new Date(start.getTime() + 120 * 60_000);
    const localEnd = `${newEnd.getFullYear()}-${String(newEnd.getMonth() + 1).padStart(2, "0")}-${String(newEnd.getDate()).padStart(2, "0")}T${String(newEnd.getHours()).padStart(2, "0")}:${String(newEnd.getMinutes()).padStart(2, "0")}`;
    await act(async () => setInput(input("End"), localEnd));
    await act(async () => button("Save")!.click());
    expect(mockApi.upsertIssueScheduling).toHaveBeenCalledWith("company-1", "issue-1", {
      scheduledAt: start.toISOString(), scheduledDurationMinutes: 120,
    });
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(start, 120)));
    await act(async () => button("Remove")!.click());
    expect(mockApi.clearIssueScheduling).toHaveBeenCalledWith("company-1", "issue-1");
    await waitFor(() => expect(container.textContent).toContain("No schedule"));
    expect(container.querySelector('[data-testid="schedule-slot"]')).toBeNull();
  });

  it("shows the slot but no control to a person without write access", async () => {
    const start = new Date(Date.now() + 60 * 60_000);
    mockApi.getIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 60) });
    await render(false);
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(start, 60)));
    expect(button("Schedule")).toBeUndefined();
    expect(button("Remove")).toBeUndefined();
    expect(input("Start")).toBeNull();
    expect(input("End")).toBeNull();
  });
});
