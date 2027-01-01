// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueScheduling } from "@paperclipai/shared";
import { IssueScheduleRow } from "./IssueScheduleRow";
import { formatSlotRange } from "../ScheduleAgendaGrid";
import { toDateTimeLocalValue } from "./helpers";

const mockApi = vi.hoisted(() => ({
  getIssueScheduling: vi.fn(),
  upsertIssueScheduling: vi.fn(),
  clearIssueScheduling: vi.fn(),
}));
vi.mock("../../api/scheduling", () => ({ schedulingApi: mockApi }));

function makeScheduling(start: Date, durationMinutes: number | null): IssueScheduling {
  const iso = start.toISOString();
  return { issueId: "issue-1", companyId: "company-1", scheduledAt: iso, deferUntil: null,
    scheduledDurationMinutes: durationMinutes, createdAt: iso, updatedAt: iso };
}
async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> | undefined;
  flushSync(() => { result = callback(); });
  await result;
}
async function waitFor(assertion: () => void, attempts = 20) {
  for (let i = 1; ; i += 1) {
    try { assertion(); return; } catch (error) { if (i >= attempts) throw error; await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); }
  }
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
    const row = <IssueScheduleRow companyId="company-1" issueId="issue-1" canWrite={canWrite} />;
    await act(async () => current.render(<QueryClientProvider client={queryClient}>{row}</QueryClientProvider>));
  }
  function button(name: string) {
    return Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === name);
  }
  function input(label: string) {
    return container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  }
  async function click(name: string) { await act(async () => button(name)!.click()); }
  function disabled(name: string) { return (button(name) as HTMLButtonElement).disabled; }

  it("saves a start and end time and shows the slot 09:00 - 12:00", async () => {
    const start = new Date(2026, 0, 5, 9, 0);
    mockApi.upsertIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 180) });
    await render();
    await waitFor(() => expect(container.textContent).toContain("No schedule"));
    await click("Schedule");
    await act(async () => { setInput(input("Start"), "2026-01-05T09:00"); setInput(input("End"), "2026-01-05T12:00"); });
    await click("Save");
    expect(mockApi.upsertIssueScheduling).toHaveBeenCalledWith("company-1", "issue-1", {
      scheduledAt: new Date("2026-01-05T09:00").toISOString(), scheduledDurationMinutes: 180,
    });
    await waitFor(() => expect(container.textContent).toContain("09:00 - 12:00"));
    expect(button("Save")).toBeUndefined();
  });
  it("refuses an end that is not after the start without calling the route", async () => {
    await render();
    await waitFor(() => expect(container.textContent).toContain("No schedule"));
    await click("Schedule");
    await act(async () => { setInput(input("Start"), "2026-01-05T12:00"); setInput(input("End"), "2026-01-05T09:00"); });
    await click("Save");
    await waitFor(() => expect(container.textContent).toContain("End must be after Start."));
    expect(mockApi.upsertIssueScheduling).not.toHaveBeenCalled();
  });
  it("shows a refusal by the server as text", async () => {
    mockApi.upsertIssueScheduling.mockRejectedValue(new Error("Scheduling is not allowed for this task."));
    await render();
    await waitFor(() => expect(container.textContent).toContain("No schedule"));
    await click("Schedule");
    await act(async () => { setInput(input("Start"), "2026-01-05T09:00"); setInput(input("End"), "2026-01-05T10:00"); });
    await click("Save");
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
  });
  it("changes and removes the slot", async () => {
    const start = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 60 * 60_000);
    mockApi.getIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 60) });
    mockApi.upsertIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 120) });
    await render();
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(start, 60)));
    await click("Schedule");
    await waitFor(() => expect(input("End").value).not.toBe(""));
    await act(async () => setInput(input("End"), toDateTimeLocalValue(new Date(start.getTime() + 120 * 60_000).toISOString())));
    await click("Save");
    expect(mockApi.upsertIssueScheduling).toHaveBeenCalledWith("company-1", "issue-1", {
      scheduledAt: start.toISOString(), scheduledDurationMinutes: 120,
    });
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(start, 120)));
    await click("Remove");
    expect(mockApi.clearIssueScheduling).toHaveBeenCalledWith("company-1", "issue-1");
    await waitFor(() => expect(container.textContent).toContain("No schedule"));
  });
  it("shows the slot but no control to a person without write access", async () => {
    const start = new Date(Date.now() + 60 * 60_000);
    mockApi.getIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 60) });
    await render(false);
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(start, 60)));
    expect(button("Schedule")).toBeUndefined();
    expect(button("Remove")).toBeUndefined();
    expect(container.querySelectorAll("input")).toHaveLength(0);
  });
  it("keeps Save, Remove and Schedule disabled while a mutation is in flight", async () => {
    const start = new Date(Date.now() + 60 * 60_000);
    mockApi.getIssueScheduling.mockResolvedValue({ scheduling: makeScheduling(start, 60) });
    mockApi.upsertIssueScheduling.mockReturnValue(new Promise(() => {}));
    await render();
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(start, 60)));
    await click("Schedule");
    await click("Save");
    await waitFor(() => expect([disabled("Schedule"), disabled("Remove"), disabled("Save")]).toEqual([true, true, true]));
    await click("Remove");
    expect(mockApi.clearIssueScheduling).not.toHaveBeenCalled();
    await act(async () => root!.unmount());
    root = null;
    mockApi.clearIssueScheduling.mockReturnValue(new Promise(() => {}));
    await render();
    await waitFor(() => expect(container.textContent).toContain(formatSlotRange(start, 60)));
    await click("Schedule");
    await click("Remove");
    await waitFor(() => expect(disabled("Save")).toBe(true));
    expect(disabled("Schedule")).toBe(true);
    await click("Save");
    expect(mockApi.upsertIssueScheduling).toHaveBeenCalledTimes(1);
  });
});
