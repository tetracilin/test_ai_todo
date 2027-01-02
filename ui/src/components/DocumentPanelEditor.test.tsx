// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentPanelEditor, DocumentPanelNewDocument } from "./DocumentPanelEditor";

const api = vi.hoisted(() => ({
  listDocuments: vi.fn(),
  getDocument: vi.fn(),
  upsertDocument: vi.fn(),
}));
vi.mock("../api/issues", () => ({ issuesApi: api }));
vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange, readOnly }: { value: string; onChange: (v: string) => void; readOnly?: boolean }) => (
    <textarea data-testid="md" value={value} readOnly={readOnly} onChange={(e) => onChange(e.target.value)} />
  ),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const artifact = { id: "document:d1", title: "plan", issue: { id: "i1", identifier: "T-1", title: "Task" } } as never;
const doc = { id: "d1", key: "plan", title: null, format: "markdown", body: "old", latestRevisionId: "r1" };

let client: QueryClient;
const roots: Array<{ unmount: () => void }> = [];

function render(element: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  root.render(element);
  roots.push(root);
}

async function setup(onDirtyChange = vi.fn()) {
  api.listDocuments.mockResolvedValue([doc]);
  api.getDocument.mockResolvedValue(doc);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <DocumentPanelEditor artifact={artifact} onDirtyChange={onDirtyChange} />
      </QueryClientProvider>,
    );
  });
  // The document list and then the document load one after the other.
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  return onDirtyChange;
}

async function type(value: string) {
  const el = document.querySelector('[data-testid="md"]') as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const saveButton = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Save") as HTMLButtonElement;

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = "";
  Object.values(api).forEach((fn) => fn.mockReset());
});

describe("DocumentPanelEditor", () => {
  it("reports unsaved changes and saves a new revision on top of the latest one", async () => {
    const onDirty = await setup();
    expect(saveButton().disabled).toBe(true);
    await type("new");
    expect(onDirty).toHaveBeenLastCalledWith("document:d1", true);
    api.upsertDocument.mockResolvedValue({ ...doc, body: "new", latestRevisionId: "r2" });
    await act(async () => saveButton().click());
    expect(api.upsertDocument).toHaveBeenCalledWith("i1", "plan", expect.objectContaining({ format: "markdown", body: "new", baseRevisionId: "r1" }));
    expect(onDirty).toHaveBeenLastCalledWith("document:d1", false);
  });

  it("shows a save error in the panel and keeps the changes", async () => {
    const onDirty = await setup();
    await type("new");
    api.upsertDocument.mockRejectedValue(new Error("Conflict"));
    await act(async () => saveButton().click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Conflict");
    expect((document.querySelector('[data-testid="md"]') as HTMLTextAreaElement).value).toBe("new");
    expect(onDirty).toHaveBeenLastCalledWith("document:d1", true);
  });

  it("saves on top of the revision the edit started from, not a newer fetched one", async () => {
    await setup();
    await type("new");
    const panelKey = client.getQueryCache().getAll().map((q) => q.queryKey).find((k) => k.includes("panel"))!;
    await act(async () => {
      client.setQueryData(panelKey, { ...doc, body: "other", latestRevisionId: "r9" });
    });
    api.upsertDocument.mockResolvedValue({ ...doc, body: "new", latestRevisionId: "r10" });
    await act(async () => saveButton().click());
    expect(api.upsertDocument).toHaveBeenCalledWith("i1", "plan", expect.objectContaining({ baseRevisionId: "r1" }));
  });

  it("keeps text typed while a save is running", async () => {
    const onDirty = await setup();
    await type("new");
    let finish: (value: unknown) => void = () => {};
    api.upsertDocument.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await act(async () => saveButton().click());
    await type("newer");
    await act(async () => finish({ ...doc, body: "new", latestRevisionId: "r2" }));
    expect((document.querySelector('[data-testid="md"]') as HTMLTextAreaElement).value).toBe("newer");
    expect(onDirty).toHaveBeenLastCalledWith("document:d1", true);
  });
});

describe("DocumentPanelNewDocument", () => {
  const createButton = (label = "Create document") =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement;
  const keyInput = () => document.querySelector('input[placeholder="Document key"]') as HTMLInputElement;
  const titleInput = () => document.querySelector('input[placeholder="Optional title"]') as HTMLInputElement;
  const md = () => document.querySelector('[data-testid="md"]') as HTMLTextAreaElement;
  const wait = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

  async function setInput(el: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function setupNew() {
    const onDirtyChange = vi.fn();
    const onCancel = vi.fn();
    const onCreated = vi.fn();
    await act(async () => {
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <DocumentPanelNewDocument tabId="new-document:1" issueId="i1" onDirtyChange={onDirtyChange} onCancel={onCancel} onCreated={onCreated} />
        </QueryClientProvider>,
      );
    });
    return { onCancel, onCreated };
  }

  async function fillDraft() {
    await setInput(keyInput(), "notes");
    await setInput(titleInput(), "Notes");
    await type("first line");
  }

  it("locks the key, title and body while create runs, and Cancel cannot drop the draft", async () => {
    const { onCancel } = await setupNew();
    await fillDraft();
    let finish: (value: unknown) => void = () => {};
    api.upsertDocument.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await act(async () => createButton().click());
    await wait();

    expect(keyInput().disabled).toBe(true);
    expect(titleInput().disabled).toBe(true);
    expect(md().readOnly).toBe(true);
    expect(createButton("Saving...").disabled).toBe(true);
    expect(createButton("Cancel").disabled).toBe(true);
    await act(async () => createButton("Cancel").click());
    expect(onCancel).not.toHaveBeenCalled();

    await setInput(keyInput(), "changed");
    await setInput(titleInput(), "changed");
    await type("changed");
    expect(keyInput().value).toBe("notes");
    expect(titleInput().value).toBe("Notes");
    expect(md().value).toBe("first line");

    await act(async () => finish({ id: "d9", key: "notes", title: "Notes" }));
  });
  it("shows the error and makes the fields editable again with the same text when create fails", async () => {
    await setupNew();
    await fillDraft();
    let fail: (reason: unknown) => void = () => {};
    api.upsertDocument.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    await act(async () => createButton().click());
    await wait();
    await act(async () => fail(new Error("Document already exists")));
    await wait();

    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Document already exists");
    expect(keyInput().disabled).toBe(false);
    expect(titleInput().disabled).toBe(false);
    expect(md().readOnly).toBe(false);
    expect(createButton("Cancel").disabled).toBe(false);
    expect(keyInput().value).toBe("notes");
    expect(titleInput().value).toBe("Notes");
    expect(md().value).toBe("first line");
  });

  it("sends exactly the typed text and reports the saved document on success", async () => {
    const { onCreated } = await setupNew();
    await fillDraft();
    const saved = { id: "d9", key: "notes", title: "Notes", format: "markdown", body: "first line", latestRevisionId: "r1" };
    api.upsertDocument.mockResolvedValue(saved);
    await act(async () => createButton().click());
    await wait();

    expect(api.upsertDocument).toHaveBeenCalledWith("i1", "notes", {
      title: "Notes",
      format: "markdown",
      body: "first line",
      baseRevisionId: null,
    });
    expect(onCreated).toHaveBeenCalledWith(saved);
  });
});
