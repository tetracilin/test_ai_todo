// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyProcessMetrics } from "./CompanyProcessMetrics";

const mockGetWedgeMetric = vi.hoisted(() => vi.fn());
const mockGetOverrideMetric = vi.hoisted(() => vi.fn());
const mockListUserDirectory = vi.hoisted(() => vi.fn());
vi.mock("../api/evidenceMetrics", () => ({ getWedgeMetric: mockGetWedgeMetric, getOverrideMetric: mockGetOverrideMetric }));
vi.mock("../api/access", () => ({ accessApi: { listUserDirectory: mockListUserDirectory } }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => { result = callback(); });
  await result;
}

async function waitForAssertion(assertion: () => void) {
  const deadline = Date.now() + 5_000;
  let lastError: unknown;
  do {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    try { assertion(); return; } catch (error) { lastError = error; }
  } while (Date.now() < deadline);
  throw lastError;
}

function row(overrides: Record<string, unknown>) {
  return {
    groupBy: "engineer", groupKey: "user-1", botCount: 0, manualCount: 0, systemCount: 0,
    otherCount: 0, sampleSize: 0, ratio: null, band: "extend_window", ...overrides,
  };
}

const directory = {
  users: [
    { principalId: "user-1", status: "active", user: { id: "user-1", email: "one@example.com", name: "Engineer One", image: null } },
    { principalId: "user-2", status: "active", user: { id: "user-2", email: "two@example.com", name: "Engineer Two", image: null } },
  ],
};

function renderMetrics() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}><CompanyProcessMetrics companyId="company-1" /></QueryClientProvider>,
    );
  });
  return { container, root };
}

function rowsText(container: ParentNode): string[] {
  return Array.from(container.querySelectorAll("[data-testid='process-metrics-row']")).map((n) => n.textContent ?? "");
}

function overrideRowsText(container: ParentNode): string[] {
  return Array.from(container.querySelectorAll("[data-testid='override-metric-row']")).map((n) => n.textContent ?? "");
}

describe("CompanyProcessMetrics", () => {
  beforeEach(() => {
    mockListUserDirectory.mockResolvedValue(directory);
    mockGetWedgeMetric.mockResolvedValue([]);
    mockGetOverrideMetric.mockResolvedValue({ rows: [], total: { closedCount: 0, overriddenCount: 0, withinLimit: null } });
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it("asks the route twice for the last 7 days, once per group and once per engineer", async () => {
    const { container, root } = renderMetrics();
    await waitForAssertion(() => { expect(mockGetWedgeMetric).toHaveBeenCalledTimes(2); });
    const today = new Date();
    const start = new Date(today);
    start.setUTCDate(start.getUTCDate() - 6);
    const from = `${start.toISOString().slice(0, 10)}T00:00:00.000Z`;
    const to = `${today.toISOString().slice(0, 10)}T23:59:59.999Z`;
    expect(mockGetWedgeMetric).toHaveBeenCalledWith("company-1", { from, to, groupBy: "company" });
    expect(mockGetWedgeMetric).toHaveBeenCalledWith("company-1", { from, to, groupBy: "engineer" });
    expect(mockGetOverrideMetric).toHaveBeenCalledWith("company-1", { from, to });
    expect(container.textContent).toContain("Tính theo người phụ trách Issue, không phải người gửi tệp.");
    await act(() => root.unmount());
  });

  it("shows counts, whole-percent share and no verdict under 15 items", async () => {
    mockGetWedgeMetric.mockImplementation(async (_c: string, o: { groupBy: string }) =>
      o.groupBy === "company"
        ? [row({ groupBy: "company", groupKey: "company-1", botCount: 12, manualCount: 2, sampleSize: 14, ratio: 12 / 14 })]
        : [],
    );
    const { container, root } = renderMetrics();
    await waitForAssertion(() => {
      const texts = rowsText(container);
      expect(texts.length).toBe(1);
      expect(texts[0]).toContain("12"); expect(texts[0]).toContain("2");
      expect(texts[0]).toContain("14"); expect(texts[0]).toContain("86%");
      expect(texts[0]).toContain("Chưa đủ 15 mục");
      expect(texts[0]).not.toContain("Đạt"); expect(texts[0]).not.toContain("Cần cải thiện");
    });
    await act(() => root.unmount());
  });

  it("shows the verdict named by the band field at 15 items and above", async () => {
    mockGetWedgeMetric.mockImplementation(async (_c: string, o: { groupBy: string }) =>
      o.groupBy === "company"
        ? [row({ groupBy: "company", groupKey: "company-1", botCount: 12, manualCount: 3, sampleSize: 15, ratio: 12 / 15, band: "pass" })]
        : [
            row({ groupKey: "user-1", botCount: 15, manualCount: 0, sampleSize: 15, ratio: 1, band: "iterate" }),
            row({ groupKey: "user-2", botCount: 5, manualCount: 10, sampleSize: 15, ratio: 5 / 15, band: "abort" }),
          ],
    );
    const { container, root } = renderMetrics();
    await waitForAssertion(() => {
      const texts = rowsText(container);
      expect(texts.length).toBe(3);
      expect(texts[0]).toContain("Đạt"); expect(texts[0]).toContain("80%");
      // The band field is the verdict: 100% bot still reads "Cần cải thiện".
      expect(texts[1]).toContain("100%");
      expect(texts[1]).toContain("Cần cải thiện");
      expect(texts[2]).toContain("Chưa đạt");
    });
    await act(() => root.unmount());
  });

  it("names people from the directory and never shows a raw id for a null or unknown person", async () => {
    mockGetWedgeMetric.mockImplementation(async (_c: string, o: { groupBy: string }) =>
      o.groupBy === "engineer"
        ? [
            row({ groupKey: null, sampleSize: 15, botCount: 15, ratio: 1, band: "pass" }),
            row({ groupKey: "ghost-id", sampleSize: 15, botCount: 15, ratio: 1, band: "pass" }),
            row({ groupKey: "user-1", sampleSize: 15, botCount: 15, ratio: 1, band: "pass" }),
          ]
        : [],
    );
    const { container, root } = renderMetrics();
    await waitForAssertion(() => {
      const texts = rowsText(container);
      expect(texts.length).toBe(3);
      expect(texts[0]).toContain("Chưa có người phụ trách");
      expect(texts[1]).toContain("Người dùng không xác định"); expect(texts[2]).toContain("Engineer One");
    });
    expect(container.textContent).not.toContain("ghost-id");
    await act(() => root.unmount());
  });

  it("survives an empty answer and says so", async () => {
    const { container, root } = renderMetrics();
    await waitForAssertion(() => { expect(container.textContent).toContain("No evidence in this range."); });
    expect(rowsText(container).length).toBe(0);
    await act(() => root.unmount());
  });

  it("shows a visible error when the user directory fails and keeps the count rows", async () => {
    mockListUserDirectory.mockRejectedValue(new Error("directory failed"));
    mockGetWedgeMetric.mockImplementation(async (_c: string, o: { groupBy: string }) =>
      o.groupBy === "engineer"
        ? [row({ groupKey: "user-1", botCount: 15, manualCount: 0, sampleSize: 15, ratio: 1, band: "pass" })]
        : [],
    );
    const { container, root } = renderMetrics();
    await waitForAssertion(() => {
      const texts = rowsText(container);
      expect(texts.length).toBe(1);
      expect(texts[0]).toContain("Người dùng không xác định"); expect(texts[0]).toContain("15");
      expect(container.textContent).toContain("Could not load the user directory");
      expect(container.textContent).toContain("directory failed");
      expect(container.textContent).not.toContain("Could not load evidence metrics.");
    });
    await act(() => root.unmount());
  });

  it("shows a loading line instead of the empty message while requests are pending", async () => {
    let resolveMetrics: (value: unknown[]) => void = () => {};
    const pending = new Promise<unknown[]>((resolve) => { resolveMetrics = resolve; });
    mockGetWedgeMetric.mockImplementation((_c: string, o: { groupBy: string }) =>
      o.groupBy === "company" ? Promise.resolve([]) : pending,
    );
    const { container, root } = renderMetrics();
    await waitForAssertion(() => {
      expect(container.textContent).toContain("Loading evidence metrics…");
      expect(container.textContent).not.toContain("No evidence in this range.");
      expect(rowsText(container).length).toBe(0);
    });
    await act(async () => {
      resolveMetrics([row({ groupKey: "user-1", botCount: 15, manualCount: 0, sampleSize: 15, ratio: 1, band: "pass" })]);
      await Promise.resolve();
    });
    await waitForAssertion(() => {
      expect(container.textContent).not.toContain("Loading evidence metrics…");
      expect(rowsText(container)[0]).toContain("Engineer One");
    });
    await act(() => root.unmount());
  });

  it("shows a visible error when the request fails", async () => {
    mockGetWedgeMetric.mockRejectedValue(new Error("Request failed: 500"));
    const { container, root } = renderMetrics();
    await waitForAssertion(() => {
      expect(container.textContent).toContain("Could not load evidence metrics.");
      expect(container.textContent).toContain("Request failed: 500");
    });
    await act(() => root.unmount());
  });

  it("shows the override table per template with the 1-in-5 verdict", async () => {
    mockGetOverrideMetric.mockResolvedValue({
      rows: [
        { templateKey: "goods-receipt", closedCount: 5, overriddenCount: 1, withinLimit: true },
        { templateKey: "software", closedCount: 4, overriddenCount: 1, withinLimit: false },
      ],
      total: { closedCount: 9, overriddenCount: 2, withinLimit: false },
    });
    const { container, root } = renderMetrics();
    await waitForAssertion(() => {
      const texts = overrideRowsText(container);
      expect(texts.length).toBe(2);
      expect(texts[0]).toContain("goods-receipt");
      expect(texts[0]).toContain("5"); expect(texts[0]).toContain("1");
      expect(texts[0]).toContain("Trong giới hạn");
      expect(texts[1]).toContain("software");
      expect(texts[1]).toContain("Vượt giới hạn 1/5");
      expect(texts[1]).not.toContain("Trong giới hạn");
    });
    await act(() => root.unmount());
  });

  it("says no Issue closed by template when the override table has no rows", async () => {
    const { container, root } = renderMetrics();
    await waitForAssertion(() => { expect(container.textContent).toContain("Chưa có Issue nào đóng theo mẫu"); });
    expect(overrideRowsText(container).length).toBe(0);
    await act(() => root.unmount());
  });

  it("shows a visible error when the override request fails", async () => {
    mockGetOverrideMetric.mockRejectedValue(new Error("Override failed: 500"));
    const { container, root } = renderMetrics();
    await waitForAssertion(() => {
      expect(container.textContent).toContain("Không tải được số liệu ghi đè.");
      expect(container.textContent).toContain("Override failed: 500");
    });
    await act(() => root.unmount());
  });
});
