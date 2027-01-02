// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiAccountsResponse } from "@paperclipai/shared";
import { AiAccounts } from "./AiAccounts";

const listAiAccountsMock = vi.hoisted(() => vi.fn());
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/aiAccounts", () => ({
  aiAccountsApi: {
    list: (companyId: string) => listAiAccountsMock(companyId),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

const SECRET_VALUE = "sk-test-secret-value";

function mockResponse(): AiAccountsResponse {
  return {
    accounts: [
      {
        id: "secret:1",
        provider: "anthropic",
        authType: "api_key",
        scope: "company",
        owner: { type: "company" },
        name: "Shared Anthropic key",
        state: "not_checked",
        lastCheckedAt: null,
        expiresAt: null,
        unattendedUse: "check_the_terms",
        agents: [{ id: "agent-1", name: "Builder Agent" }],
        canManage: true,
        // A secret value never belongs in this payload; the page must not echo one even if present.
        value: SECRET_VALUE,
      },
      {
        id: "secret:2",
        provider: "openai",
        authType: "cli_login",
        scope: "user",
        owner: { type: "user", userId: "user-1", name: "Dana Operator" },
        name: "Personal OpenAI login",
        state: "not_checked",
        lastCheckedAt: "2026-12-30T10:00:00.000Z",
        expiresAt: "2027-03-01T00:00:00.000Z",
        unattendedUse: "check_the_terms",
        agents: [{ id: "agent-2", name: "Reviewer Agent" }],
        canManage: false,
      },
    ],
    unassignedAgents: [{ id: "agent-3", name: "Scout Agent" }],
  } as AiAccountsResponse;
}

describe("AiAccounts", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    listAiAccountsMock.mockResolvedValue(mockResponse());
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it("renders the accounts table and unassigned agents from the mocked API answer", async () => {
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AiAccounts />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(listAiAccountsMock).toHaveBeenCalledWith("company-1");

    const text = container.textContent ?? "";
    const headers = Array.from(container.querySelectorAll("th")).map((th) => th.textContent);
    expect(headers).toEqual([
      "Provider",
      "Type",
      "Shared or personal",
      "Owner",
      "State",
      "Unattended use",
      "Last check",
      "End date",
      "Agents",
    ]);

    expect(text).toContain("Anthropic");
    expect(text).toContain("OpenAI");
    expect(text).toContain("API key");
    expect(text).toContain("CLI login");
    expect(text).toContain("Shared");
    expect(text).toContain("Personal");
    expect(text).toContain("Company");
    expect(text).toContain("Dana Operator");
    expect(text).toContain("Not checked");
    expect(text).toContain("Check the terms");
    expect(text).toContain("Builder Agent");
    expect(text).toContain("Reviewer Agent");
    // Two missing values on the first row (last check and end date) show as Unknown.
    expect(text.split("Unknown").length - 1).toBe(2);

    expect(text).toContain("Agents without an AI account");
    expect(text).toContain("Scout Agent");
    const headings = Array.from(container.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).toContain("Agents without an AI account");

    await act(async () => {
      root.unmount();
    });
  });

  it("offers no add, edit, test or delete control and never shows a secret value", async () => {
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AiAccounts />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(container.querySelectorAll("input, textarea, select, button")).toHaveLength(0);
    expect(container.textContent).not.toContain(SECRET_VALUE);

    await act(async () => {
      root.unmount();
    });
  });
});
