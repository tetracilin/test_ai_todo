// @vitest-environment jsdom

import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentPopoverPanel, type DocumentPanelRequest } from "./DocumentPopoverPanel";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  listDocuments: vi.fn(),
  getDocument: vi.fn(),
  upsertDocument: vi.fn(),
}));
vi.mock("../api/artifacts", () => ({ artifactsApi: { list: mocks.list } }));
vi.mock("../api/issues", () => ({
  issuesApi: { listDocuments: mocks.listDocuments, getDocument: mocks.getDocument, upsertDocument: mocks.upsertDocument },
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

  it("opens two new document tabs, keeps a draft across a switch and shows the saved name", async () => {
    mocks.list.mockResolvedValue({ artifacts: [], nextCursor: null });
    const saved = { id: "d3", key: "meeting", title: "Meeting notes", format: "markdown", body: "hello\nworld", latestRevisionId: "r1" };
    mocks.listDocuments.mockResolvedValue([...docs, saved]);
    mocks.getDocument.mockImplementation(async (_issue: string, key: string) => [...docs, saved].find((d) => d.key === key));
    mocks.upsertDocument.mockResolvedValue(saved);
    const container = document.createElement("div"); document.body.appendChild(container);
    function Harness() {
      const [request, setRequest] = useState<DocumentPanelRequest | null>(null); const nonce = useRef(0);
      return (<><button data-testid="new" onClick={() => setRequest({ kind: "new-document", nonce: (nonce.current += 1) })}>New</button>
        <DocumentPopoverPanel documentKey="plan" request={request} issue={issue} onClose={() => {}} companyId="c1" projectId="p1" /></>);
    }
    const wait = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    const click = async (selector: string) => { await act(async () => { (document.querySelector(selector) as HTMLElement).click(); }); await wait(); };
    const tabs = () => [...document.querySelectorAll('[data-testid="document-panel-edit"] [role="tab"]')].map((tab) => tab.textContent);
    const visible = (selector: string) => document.querySelector(`[data-testid="document-panel-edit"] .mt-3:not([hidden]) ${selector}`) as HTMLInputElement | HTMLTextAreaElement;
    const typeInto = async (selector: string, value: string) => {
      const el = visible(selector); const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      await act(async () => { Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    await act(async () => { createRoot(container).render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Harness /></QueryClientProvider>); });
    await wait(); await click('[data-testid="new"]'); await click('[data-testid="new"]');
    expect(tabs()).toEqual(["New document", "New document 2"]);
    await click('[data-tab-id="new-document:1"]');
    await typeInto('input[placeholder="Document key"]', "meeting"); await typeInto('input[placeholder="Optional title"]', "Meeting notes"); await typeInto('[data-testid="md"]', "hello\nworld");
    expect(document.querySelector('[data-tab-id="new-document:1"]')?.textContent).toContain("*");
    await click('[data-tab-id="new-document:2"]'); await click('[data-tab-id="new-document:1"]');
    expect(visible('input[placeholder="Document key"]').value).toBe("meeting"); expect(visible('[data-testid="md"]').value).toBe("hello\nworld");
    const create = [...document.querySelectorAll('[data-testid="document-panel-edit"] button')].find((button) => button.textContent === "Create document") as HTMLButtonElement;
    await act(async () => { create.click(); }); await wait(); await wait();
    expect(mocks.upsertDocument).toHaveBeenCalledWith("i1", "meeting", expect.objectContaining({ title: "Meeting notes", format: "markdown", body: "hello\nworld", baseRevisionId: null }));
    expect(tabs()).toEqual(["Meeting notes", "New document 2"]);
    // The tab now shows the saved document with exactly the text that was sent.
    await wait();
    expect(visible('[data-testid="md"]').value).toBe("hello\nworld");
  });
});
