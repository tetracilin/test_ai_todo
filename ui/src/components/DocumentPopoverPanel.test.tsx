// @vitest-environment jsdom

import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPANY_ARTIFACTS_MAX_LIMIT } from "@paperclipai/shared";
import { DocumentPopoverPanel, type DocumentPanelRequest } from "./DocumentPopoverPanel";
import { issuesApi } from "../api/issues";
import { artifactTreePaths } from "./DocumentPanelFileTree";
import { PanelProvider, usePanel } from "../context/PanelContext";

const mockList = vi.hoisted(() => vi.fn());
vi.mock("../api/artifacts", () => ({ artifactsApi: { list: mockList } }));
// Word and Excel tabs open the Office editor, which lists the task's versioned files.
vi.mock("../api/issues", () => {
  const doc = (id: string, key: string, title: string, body: string) => ({ id, key, title, format: "markdown", body, latestRevisionId: "r1" });
  const api = { listArtifacts: vi.fn().mockResolvedValue({ artifacts: [] }), uploadArtifact: vi.fn(), createArtifactEditorSession: vi.fn(), listDocuments: vi.fn(async (issueId: string) => [issueId === "i2" ? doc("d2", "notes", "Other", "Other task body") : doc("d1", "plan", "Plan", "Plan body")]), getDocument: vi.fn(async (issueId: string, key: string) => (issueId === "i2" ? doc("d2", key, "Other", "Other task body") : doc("d1", key, "Plan", "Plan body"))) };
  return { issuesApi: api };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function artifact(id: string, title: string, identifier = "T-1") {
  return { id, title, issue: { id: "i1", identifier, title: "Task" } };
}

async function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <DocumentPopoverPanel documentKey="plan" onClose={() => {}} companyId="c1" projectId="p1" />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return root;
}

afterEach(() => {
  document.body.innerHTML = "";
  mockList.mockReset();
});

async function renderHarness({ onClose = () => {}, unsavedIds }: { onClose?: () => void; unsavedIds?: Set<string> } = {}) {
  mockList.mockResolvedValue({ artifacts: [artifact("a1", "budget.xlsx")], nextCursor: null });
  const container = document.createElement("div"); document.body.appendChild(container);
  function Harness() {
    const [key, setKey] = useState<string | null>("plan");
    const openerRef = useRef<HTMLButtonElement | null>(null);
    const { documentPanelOpen } = usePanel();
    return (<>
      <span data-testid="doc-open">{String(documentPanelOpen)}</span><button ref={openerRef} data-testid="opener">Opener</button>
      <div id="document-panel-slot" /><DocumentPopoverPanel documentKey={key} onClose={() => { onClose(); setKey(null); }} returnFocusRef={openerRef} companyId="c1" projectId="p1" unsavedIds={unsavedIds} />
    </>);
  }
  const root = createRoot(container);
  await act(async () => { root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PanelProvider><Harness /></PanelProvider></QueryClientProvider>); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { root, container };
}

describe("DocumentPopoverPanel side panel", () => {
  const click = (selector: string) => act(async () => { (document.querySelector(selector) as HTMLElement).click(); });
  const press = (key: string) => act(async () => { document.querySelector('[role="separator"]')!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  const panel = () => document.querySelector('[data-testid="document-popover-panel"]') as HTMLElement;
  const openFile = async () => { await click('[data-file-tree-path="T-1"]'); await click('[data-file-tree-path="T-1/budget.xlsx"]'); };

  it("is not a modal, hides the chat and keeps its width across a reload", async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    try {
      const first = await renderHarness();
      expect(panel().getAttribute("role")).toBeNull(); expect(panel().getAttribute("aria-modal")).toBeNull();
      expect(document.querySelector('[data-testid="document-panel-chat"]')).toBeNull(); expect(document.querySelector('[data-testid="document-panel-file-tree"]')!.className).toContain("max-h-48");
      const width = () => panel().style.getPropertyValue("--panel-width");
      expect(width()).toBe("480px"); await press("ArrowRight"); expect(width()).toBe("500px");
      expect(window.localStorage.getItem("documentPanel.width")).toBe("500"); expect(window.localStorage.getItem("taskChatRedesign.propertiesPaneWidth")).toBeNull();
      first.root.unmount(); first.container.remove();
      await renderHarness();
      expect(width()).toBe("500px");
      await click('[aria-label="Hide file tree"]'); expect(document.querySelector('[data-testid="document-panel-file-tree"]')).toBeNull();
    } finally { Object.defineProperty(window, "innerWidth", { value: original, configurable: true }); }
  });
  it("asks before closing an unsaved document, then returns focus and restores the panels", async () => {
    const onClose = vi.fn();
    await renderHarness({ onClose, unsavedIds: new Set(["a1"]) });
    await openFile();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click('[aria-label="Close document panel"]');
    expect(confirm).toHaveBeenCalledTimes(1); expect(onClose).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await click('[aria-label="Close document panel"]');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.querySelector('[data-testid="opener"]'));
    expect(document.querySelector('[data-testid="doc-open"]')?.textContent).toBe("false");
    confirm.mockRestore();
  });
  it("asks before navigating away or unloading with an unsaved tab", async () => {
    await renderHarness({ unsavedIds: new Set(["a1"]) });
    await openFile();
    const link = document.createElement("a"); link.href = "#dashboard"; document.body.appendChild(link);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const blocked = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { link.dispatchEvent(blocked); });
    expect(confirm).toHaveBeenCalledTimes(1); expect(blocked.defaultPrevented).toBe(true);
    const dl = document.createElement("a"); dl.href = "#file"; dl.download = ""; document.body.appendChild(dl);
    const download = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { dl.dispatchEvent(download); });
    expect(confirm).toHaveBeenCalledTimes(1); expect(download.defaultPrevented).toBe(false);
    confirm.mockReturnValue(true);
    const allowed = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { link.dispatchEvent(allowed); });
    expect(confirm).toHaveBeenCalledTimes(2); expect(allowed.defaultPrevented).toBe(false);
    const unload = new Event("beforeunload", { cancelable: true });
    await act(async () => { window.dispatchEvent(unload); });
    expect(unload.defaultPrevented).toBe(true);
    confirm.mockRestore();
  });
});

describe("DocumentPopoverPanel file tree", () => {
  it("lists project artifacts, toggles folders by keyboard and opens a file as a tab", async () => {
    mockList.mockResolvedValue({
      artifacts: [artifact("a1", "budget.xlsx"), artifact("a2", "spec.docx")],
      nextCursor: null,
    });
    await renderPanel();
    expect(mockList).toHaveBeenCalledWith("c1", expect.objectContaining({ projectId: "p1" }));

    const folder = document.querySelector('[data-file-tree-path="T-1"]') as HTMLElement;
    expect(folder).not.toBeNull();
    expect(document.querySelector('[data-file-tree-path="T-1/budget.xlsx"]')).toBeNull();

    await act(async () => {
      folder.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const file = document.querySelector('[data-file-tree-path="T-1/budget.xlsx"]') as HTMLElement;
    expect(file).not.toBeNull();

    await act(async () => {
      file.click();
    });
    const tab = document.querySelector('[data-testid="document-panel-edit"] [role="tab"]');
    expect(tab?.textContent).toBe("budget.xlsx");

    await act(async () => {
      folder.click();
    });
    expect(document.querySelector('[data-file-tree-path="T-1/budget.xlsx"]')).toBeNull();
  });

  it("requests no more files than the server allows", async () => {
    mockList.mockResolvedValue({ artifacts: [], nextCursor: null });
    await renderPanel();
    const options = mockList.mock.calls[0][1] as { limit: number };
    expect(options.limit).toBeLessThanOrEqual(COMPANY_ARTIFACTS_MAX_LIMIT);
  });

  it("keeps three same-named attachments of one task apart", () => {
    const paths = artifactTreePaths([
      artifact("attachment:11111111-aaaa", "same.docx"),
      artifact("attachment:22222222-bbbb", "same.docx"),
      artifact("attachment:33333333-cccc", "same.docx"),
    ] as never);
    expect(paths.size).toBe(3);
  });

  it("shows an empty message when the project has no artifacts", async () => {
    mockList.mockResolvedValue({ artifacts: [], nextCursor: null });
    await renderPanel();
    expect(document.querySelector('[data-testid="document-panel-file-tree"]')?.textContent).toContain("No artifacts");
  });
});

describe("DocumentPopoverPanel document requests", () => {
  it("selects an open document tab instead of adding one when a row opens a file the tree opened first", async () => {
    mockList.mockResolvedValue({ artifacts: [artifact("document:d1", "Plan"), artifact("document:d2", "Notes")], nextCursor: null });
    const container = document.createElement("div"); document.body.appendChild(container);
    function Harness() {
      const [request, setRequest] = useState<DocumentPanelRequest | null>(null); const nonce = useRef(0);
      return (<><button data-testid="row-open" onClick={() => setRequest({ kind: "document", document: { id: "d1", key: "plan", title: "Plan" }, nonce: (nonce.current += 1) })}>Open row</button>
        <DocumentPopoverPanel documentKey="plan" request={request} issue={{ id: "i1", identifier: "T-1", title: "Task" }} onClose={() => {}} companyId="c1" projectId="p1" /></>);
    }
    const wait = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const click = async (selector: string) => { await act(async () => { (document.querySelector(selector) as HTMLElement).click(); }); await wait(); };
    await act(async () => { createRoot(container).render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Harness /></QueryClientProvider>); });
    await wait();
    const tabs = () => [...document.querySelectorAll('[data-testid="document-panel-edit"] [role="tab"]')];
    await click('[data-file-tree-path="T-1"]'); await click('[data-file-tree-path="T-1/Plan"]'); await click('[data-file-tree-path="T-1/Notes"]');
    expect(tabs().map((tab) => tab.textContent)).toEqual(["Plan", "Notes"]);
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
    await click('[data-testid="row-open"]');
    expect(tabs().map((tab) => tab.textContent)).toEqual(["Plan", "Notes"]);
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
  });
  it("opens a Word or Excel attachment from its row in one tab, even when used twice", async () => {
    mockList.mockResolvedValue({ artifacts: [], nextCursor: null });
    const attachment = { id: "a1", originalFilename: "budget.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", contentPath: "/api/attachments/a1/content" };
    const container = document.createElement("div"); document.body.appendChild(container);
    function Harness() {
      const [request, setRequest] = useState<DocumentPanelRequest | null>(null); const nonce = useRef(0);
      return (<><button data-testid="row-edit" onClick={() => setRequest({ kind: "attachment", attachment, nonce: (nonce.current += 1) })}>Edit</button>
        <DocumentPopoverPanel documentKey="plan" request={request} issue={{ id: "i1", identifier: "T-1", title: "Task" }} onClose={() => {}} companyId="c1" projectId="p1" /></>);
    }
    const wait = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const click = async (selector: string) => { await act(async () => { (document.querySelector(selector) as HTMLElement).click(); }); await wait(); };
    const tabs = () => [...document.querySelectorAll('[data-testid="document-panel-edit"] [role="tab"]')];
    await act(async () => { createRoot(container).render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Harness /></QueryClientProvider>); });
    await wait();
    await click('[data-testid="row-edit"]');
    expect(tabs().map((tab) => tab.textContent)).toEqual(["budget.xlsx"]);
    expect(document.querySelector('[data-testid="document-panel-edit"]')?.textContent).toContain("Edit with OpenOffice");
    expect(issuesApi.uploadArtifact).not.toHaveBeenCalled();
    await click('[data-testid="row-edit"]');
    expect(tabs().map((tab) => tab.textContent)).toEqual(["budget.xlsx"]);
    expect(issuesApi.uploadArtifact).not.toHaveBeenCalled();
  });
  it("opens a file tree document of another task through that task's documents API", async () => {
    mockList.mockResolvedValue({ artifacts: [{ id: "document:d2", title: "Notes", issue: { id: "i2", identifier: "T-2", title: "Other" } }], nextCursor: null });
    const subject = { documentsQueryKey: ["page"], documentRevisionsQueryKey: (key: string) => ["page", key], listDocuments: vi.fn().mockResolvedValue([]), getDocument: vi.fn(), upsertDocument: vi.fn() };
    const container = document.createElement("div"); document.body.appendChild(container);
    const wait = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const click = async (selector: string) => { await act(async () => { (document.querySelector(selector) as HTMLElement).click(); }); await wait(); };
    await act(async () => { createRoot(container).render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DocumentPopoverPanel documentKey="plan" issue={{ id: "i1", identifier: "T-1", title: "Task" }} subject={subject} onClose={() => {}} companyId="c1" projectId="p1" /></QueryClientProvider>); });
    await wait(); await click('[data-file-tree-path="T-2"]'); await click('[data-file-tree-path="T-2/Notes"]'); await wait();
    expect(document.querySelector('[data-testid="document-panel-edit"]')?.textContent).toContain("Other task body");
    expect(subject.listDocuments).not.toHaveBeenCalled();
  });
});

describe("DocumentPopoverPanel tabs", () => {
  const tabs = () => [...document.querySelectorAll('[data-testid="document-panel-edit"] [role="tab"]')];
  const click = async (selector: string) => {
    await act(async () => {
      (document.querySelector(selector) as HTMLElement).click();
    });
  };
  const key = async (el: Element, name: string) => {
    await act(async () => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
    });
  };
  async function openFiles(names: string[], unsavedIds?: Set<string>, onClose: () => void = () => {}) {
    mockList.mockResolvedValue({
      artifacts: [artifact("a1", "budget.xlsx"), artifact("a2", "spec.docx")],
      nextCursor: null,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.appendChild(container);
    await act(async () => {
      createRoot(container).render(
        <QueryClientProvider client={queryClient}>
          <DocumentPopoverPanel documentKey="plan" onClose={onClose} companyId="c1" projectId="p1" unsavedIds={unsavedIds} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await click('[data-file-tree-path="T-1"]');
    for (const name of names) await click('[data-file-tree-path="T-1/' + name + '"]');
  }

  it("does not open a second tab for an open file and shows its name in the pane", async () => {
    await openFiles(["budget.xlsx", "spec.docx", "budget.xlsx"]);
    expect(tabs().map((t) => t.textContent)).toEqual(["budget.xlsx", "spec.docx"]);
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector('[data-testid="document-panel-edit"] .mt-3')?.textContent).toContain("budget.xlsx");
  });

  it("closes a tab with the close control and with the Delete key", async () => {
    await openFiles(["budget.xlsx", "spec.docx"]);
    await click('[aria-label="Close budget.xlsx"]');
    expect(tabs().map((t) => t.textContent)).toEqual(["spec.docx"]);
    await key(tabs()[0], "Delete");
    expect(tabs()).toHaveLength(0);
  });

  it("moves between tabs with the arrow keys", async () => {
    await openFiles(["budget.xlsx", "spec.docx"]);
    await key(tabs()[1], "ArrowRight");
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
  });

  it("asks before closing a tab with unsaved changes", async () => {
    await openFiles(["budget.xlsx"], new Set(["a1"]));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click('[aria-label="Close budget.xlsx"]');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(tabs()).toHaveLength(1);
    confirm.mockReturnValue(true);
    await click('[aria-label="Close budget.xlsx"]');
    expect(tabs()).toHaveLength(0);
    confirm.mockRestore();
  });

  it("keeps the active tab when Delete on an unsaved tab is cancelled", async () => {
    await openFiles(["budget.xlsx", "spec.docx"], new Set(["a1"]));
    await click('[data-tab-id="a1"]');
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await key(tabs()[0], "Delete");
    expect(tabs()).toHaveLength(2);
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
    confirm.mockRestore();
  });

  it("asks before closing the panel with an unsaved tab", async () => {
    const onClose = vi.fn();
    await openFiles(["budget.xlsx"], new Set(["a1"]), onClose);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const dialog = document.querySelector('[data-testid="document-popover-panel"]') as HTMLElement;
    await key(dialog, "Escape");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(tabs()).toHaveLength(1);
    confirm.mockReturnValue(true);
    await key(dialog, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
  });
});
