// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentPopoverPanel } from "./DocumentPopoverPanel";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  listDocuments: vi.fn(),
  getDocument: vi.fn(),
}));
vi.mock("../api/artifacts", () => ({ artifactsApi: { list: mocks.list } }));
vi.mock("../api/issues", () => ({
  issuesApi: { listDocuments: mocks.listDocuments, getDocument: mocks.getDocument, upsertDocument: vi.fn() },
}));
vi.mock("./DocumentPanelChat", () => ({ DocumentPanelChat: () => null }));
vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea data-testid="md" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const issue = { id: "i1", identifier: "T-1", title: "Task" };
const docs = [
  { id: "d1", key: "plan", title: null, format: "markdown", body: "one", latestRevisionId: "r1" },
  { id: "d2", key: "notes", title: null, format: "markdown", body: "two", latestRevisionId: "r1" },
];

afterEach(() => {
  document.body.innerHTML = "";
  Object.values(mocks).forEach((fn) => fn.mockReset());
});

describe("DocumentPopoverPanel drafts", () => {
  it("keeps the draft and the unsaved mark when the user switches tabs and comes back", async () => {
    mocks.list.mockResolvedValue({
      artifacts: [
        { id: "document:d1", title: "plan", issue },
        { id: "document:d2", title: "notes", issue },
      ],
      nextCursor: null,
    });
    mocks.listDocuments.mockResolvedValue(docs);
    mocks.getDocument.mockImplementation(async (_issue: string, key: string) => docs.find((d) => d.key === key));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const wait = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    const click = async (selector: string) => {
      await act(async () => {
        (document.querySelector(selector) as HTMLElement).click();
      });
      await wait();
    };
    await act(async () => {
      createRoot(container).render(
        <QueryClientProvider client={queryClient}>
          <DocumentPopoverPanel documentKey="plan" onClose={() => {}} companyId="c1" projectId="p1" />
        </QueryClientProvider>,
      );
    });
    await wait();
    await click('[data-file-tree-path="T-1"]');
    await click('[data-file-tree-path="T-1/plan"]');
    await click('[data-file-tree-path="T-1/notes"]');
    await wait();
    await wait();

    await click('[data-tab-id="document:d1"]');
    const visibleEditor = () =>
      document.querySelector('[data-testid="document-panel-edit"] .mt-3:not([hidden]) [data-testid="md"]') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(visibleEditor(), "edited");
      visibleEditor().dispatchEvent(new Event("input", { bubbles: true }));
    });

    await click('[data-tab-id="document:d2"]');
    expect(visibleEditor().value).toBe("two");
    await click('[data-tab-id="document:d1"]');
    expect(visibleEditor().value).toBe("edited");

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click('[aria-label="Close plan"]');
    expect(confirm).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
  });
});
