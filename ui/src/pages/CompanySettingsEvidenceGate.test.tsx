// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanySettings } from "./CompanySettings";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "../lib/queryKeys";

const mockState = vi.hoisted(() => ({
  selectedCompany: {
    id: "company-1",
    name: "Acme",
    description: null,
    brandColor: null,
    logoUrl: null,
    status: "active",
    issuePrefix: "ACM",
    evidenceGateEnabled: false,
    requireBoardApprovalForNewAgents: false,
    interactionResolverGovernance: {},
  } as Record<string, unknown>,
}));

const mockCompaniesApi = vi.hoisted(() => ({
  update: vi.fn(),
  get: vi.fn(),
}));

const mockTaskEstimatesApi = vi.hoisted(() => ({ getEstimatorSettings: vi.fn(), saveEstimatorSettings: vi.fn(), getMyExperience: vi.fn() }));

const mockAssetsApi = vi.hoisted(() => ({
  uploadCompanyLogo: vi.fn(),
}));

const mockSetBreadcrumbs = vi.hoisted(() => vi.fn());

vi.mock("../api/companies", () => ({
  companiesApi: mockCompaniesApi,
}));

vi.mock("../api/taskEstimates", () => ({ taskEstimatesApi: mockTaskEstimatesApi }));

vi.mock("../api/assets", () => ({
  assetsApi: mockAssetsApi,
}));

vi.mock("./InstanceGeneralSettings", () => ({
  InstanceGeneralSettings: () => null,
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [mockState.selectedCompany],
    selectedCompany: mockState.selectedCompany,
    selectedCompanyId: "company-1",
    setSelectedCompanyId: vi.fn(),
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver ?? ResizeObserverStub;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

async function waitForAssertion(assertion: () => void) {
  const deadline = Date.now() + 5_000;
  let lastError: unknown;
  do {
    await flushReact();
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
    }
  } while (Date.now() < deadline);
  throw lastError;
}

function click(element: Element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function renderSettings(queryClient: QueryClient, extra?: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          {extra}
          <CompanySettings />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return { container, root };
}

function getGateToggle(container: ParentNode): HTMLButtonElement {
  const toggle = container.querySelector<HTMLButtonElement>(
    "[data-testid='company-settings-evidence-gate-toggle']",
  );
  if (!toggle) throw new Error("evidence gate toggle not found");
  return toggle;
}

function CompanyDetailProbe({ queryFn }: { queryFn: () => Promise<unknown> }) {
  useQuery({
    queryKey: queryKeys.companies.detail("company-1"),
    queryFn,
  });
  return null;
}

describe("CompanySettings evidence gate toggle", () => {
  beforeEach(() => {
    mockState.selectedCompany = {
      id: "company-1",
      name: "Acme",
      description: null,
      brandColor: null,
      logoUrl: null,
      status: "active",
      issuePrefix: "ACM",
      evidenceGateEnabled: false,
      requireBoardApprovalForNewAgents: false,
      interactionResolverGovernance: {},
    };
    mockCompaniesApi.update.mockResolvedValue({ ...mockState.selectedCompany, evidenceGateEnabled: true });
    const settings = { companyId: "company-1", enabled: false, provider: "history", minutesPerManDay: 480, allowedInputs: { who: true, experience: true, description: true, clarity: true, pastRuns: true } };
    mockTaskEstimatesApi.getEstimatorSettings.mockResolvedValue({ settings, canEdit: true }); mockTaskEstimatesApi.getMyExperience.mockResolvedValue({ level: 2 });
    mockTaskEstimatesApi.saveEstimatorSettings.mockImplementation(async (_companyId: string, data: object) => ({ settings: { ...settings, ...data } }));
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it("names the toggle and explains the rule and the Cancelled exception", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container, root } = renderSettings(queryClient);
    await flushReact();

    const text = container.textContent ?? "";
    expect(text).toContain("Require evidence before Done");
    expect(text).toContain("at least one piece of evidence");
    expect(text).toContain("Cancelled stays possible");

    await act(() => {
      root.unmount();
    });
  });

  it("shows the saved value of evidenceGateEnabled from company data", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const off = renderSettings(queryClient);
    await flushReact();
    expect(getGateToggle(off.container).getAttribute("aria-checked")).toBe("false");
    await act(() => {
      off.root.unmount();
    });
    off.container.remove();

    mockState.selectedCompany = { ...mockState.selectedCompany, evidenceGateEnabled: true };
    const on = renderSettings(queryClient);
    await flushReact();
    expect(getGateToggle(on.container).getAttribute("aria-checked")).toBe("true");
    await act(() => {
      on.root.unmount();
    });
  });

  it("sends only evidenceGateEnabled and reloads the company detail query after saving", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const detailQueryFn = vi.fn().mockResolvedValue({
      id: "company-1",
      evidenceGateEnabled: true,
    });
    const { container, root } = renderSettings(
      queryClient,
      <CompanyDetailProbe queryFn={detailQueryFn} />,
    );
    await flushReact();
    const callsBefore = detailQueryFn.mock.calls.length;

    await act(async () => {
      click(getGateToggle(container));
    });

    await waitForAssertion(() => {
      expect(mockCompaniesApi.update).toHaveBeenCalledTimes(1);
    });
    expect(mockCompaniesApi.update).toHaveBeenCalledWith("company-1", {
      evidenceGateEnabled: true,
    });
    await waitForAssertion(() => {
      expect(detailQueryFn.mock.calls.length).toBeGreaterThan(callsBefore);
    });

    await act(() => {
      root.unmount();
    });
  });

  it("locks the toggle while saving", async () => {
    let resolveUpdate: (value: unknown) => void = () => {};
    mockCompaniesApi.update.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container, root } = renderSettings(queryClient);
    await flushReact();

    await act(async () => {
      click(getGateToggle(container));
    });
    await waitForAssertion(() => {
      expect(getGateToggle(container).disabled).toBe(true);
    });

    await act(async () => {
      resolveUpdate({ ...mockState.selectedCompany, evidenceGateEnabled: true });
    });
    await waitForAssertion(() => {
      expect(getGateToggle(container).disabled).toBe(false);
    });

    await act(() => {
      root.unmount();
    });
  });

  it("shows the server refusal next to the toggle and keeps the saved value", async () => {
    mockCompaniesApi.update.mockRejectedValue(new Error("Evidence gate change refused"));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container, root } = renderSettings(queryClient);
    await flushReact();

    await act(async () => {
      click(getGateToggle(container));
    });

    await waitForAssertion(() => {
      expect(container.textContent).toContain("Evidence gate change refused");
    });
    expect(getGateToggle(container).getAttribute("aria-checked")).toBe("false");

    await act(() => {
      root.unmount();
    });
  });

  it("shows the estimator settings, says the level is used for estimates only and saves a disabled input", async () => {
    const { container, root } = renderSettings(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    await waitForAssertion(() => { expect(container.textContent).toContain("used for estimates only"); expect(container.textContent).toContain("Your experience level: 2"); });
    const checkbox = Array.from(container.querySelectorAll("label")).find((label) => label.textContent?.includes("Task description"))?.querySelector("input");
    await act(async () => { click(checkbox!); });
    const save = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Save estimator settings"));
    await act(async () => { click(save!); });
    await waitForAssertion(() => { expect(mockTaskEstimatesApi.saveEstimatorSettings).toHaveBeenCalledWith("company-1", { enabled: false, minutesPerManDay: 480, allowedInputs: { who: true, experience: true, description: false, clarity: true, pastRuns: true } }); });
    await act(() => { root.unmount(); });
  });

  it("makes the estimator settings read-only for a non-admin", async () => {
    mockTaskEstimatesApi.getEstimatorSettings.mockResolvedValue({ settings: { companyId: "company-1", enabled: false, provider: "history", minutesPerManDay: 480, allowedInputs: {} }, canEdit: false }); const { container, root } = renderSettings(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const section = container.querySelector("[data-testid='company-settings-estimator-section']")!;
    await waitForAssertion(() => { expect(section.textContent).toContain("Only company admins can change these settings."); });
    const controls = Array.from(section.querySelectorAll<HTMLInputElement>("input[type='number'], input[type='checkbox']"));
    const toggle = section.querySelector<HTMLButtonElement>("[data-testid='company-settings-estimator-enabled-toggle']")!, save = Array.from(section.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("Save estimator settings"))!;
    expect([controls.length, controls.every((el) => el.disabled), toggle.disabled, save.disabled]).toEqual([6, true, true, true]);
    await act(() => { root.unmount(); });
  });

  it("lets an admin save when the stored man-day is under one hour", async () => {
    mockTaskEstimatesApi.getEstimatorSettings.mockResolvedValue({ settings: { companyId: "company-1", enabled: false, provider: "history", minutesPerManDay: 30, allowedInputs: {} }, canEdit: true }); const { container, root } = renderSettings(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const section = container.querySelector("[data-testid='company-settings-estimator-section']")!;
    await waitForAssertion(() => { expect(section.querySelector<HTMLInputElement>("input[type='number']")!.value).toBe("0.5"); });
    const save = Array.from(section.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("Save estimator settings"))!;
    expect(save.disabled).toBe(false);
    await act(async () => { click(save); });
    await waitForAssertion(() => { expect(mockTaskEstimatesApi.saveEstimatorSettings).toHaveBeenCalledWith("company-1", { enabled: false, minutesPerManDay: 30, allowedInputs: { who: true, experience: true, description: true, clarity: true, pastRuns: true } }); });
    await act(() => { root.unmount(); });
  });
});
