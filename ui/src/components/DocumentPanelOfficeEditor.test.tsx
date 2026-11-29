// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentPanelEditor } from "./DocumentPanelEditor";
import { panelEditorKind } from "./DocumentPanelOfficeEditor";
import { readModifiedMessage } from "./OfficeEditorEmbed";

const api = vi.hoisted(() => ({
  uploadArtifact: vi.fn(),
  listArtifacts: vi.fn(),
  createArtifactEditorSession: vi.fn(),
  listDocuments: vi.fn(),
  getDocument: vi.fn(),
  upsertDocument: vi.fn(),
}));
vi.mock("../api/issues", () => ({ issuesApi: api }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const issue = { id: "i1", identifier: "T-1", title: "Task" };
const file = (title: string, id = "attachment:a1") =>
  ({ id, title, issue, downloadPath: "/api/dl/a1", contentPath: "/api/c/a1" }) as never;

async function render(artifact: never, onDirtyChange = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  await act(async () => {
    createRoot(container).render(
      <QueryClientProvider client={queryClient}>
        <DocumentPanelEditor artifact={artifact} companyId="c1" onDirtyChange={onDirtyChange} />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  return onDirtyChange;
}

afterEach(() => {
  document.body.innerHTML = "";
  Object.values(api).forEach((fn) => fn.mockReset());
});

describe("panelEditorKind", () => {
  it("lets the file type decide the editor", () => {
    expect(panelEditorKind(file("plan", "document:d1"))).toBe("markdown");
    expect(panelEditorKind(file("Report.DOCX"))).toBe("office");
    expect(panelEditorKind(file("sheet.xlsx"))).toBe("office");
    expect(panelEditorKind(file("photo.png"))).toBe("unsupported");
  });
});

describe("readModifiedMessage", () => {
  it("reads the modified flag from the editor message", () => {
    expect(readModifiedMessage(JSON.stringify({ MessageId: "Doc_ModifiedStatus", Values: { Modified: true } }))).toBe(true);
    expect(readModifiedMessage({ MessageId: "Doc_ModifiedStatus", Values: { Modified: false } })).toBe(false);
    expect(readModifiedMessage({ MessageId: "Other" })).toBeNull();
    expect(readModifiedMessage("not json")).toBeNull();
  });
});

describe("DocumentPanelEditor for Office and other files", () => {
  it("shows a message and a download link for an unsupported type", async () => {
    await render(file("photo.png"));
    expect(document.body.textContent).toContain("cannot be edited here");
    expect(document.querySelector("a[download]")?.getAttribute("href")).toBe("/api/dl/a1");
  });

  it("imports an attachment, opens it in the WOPI editor by the new id and reports unsaved changes", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(["x"]) }));
    api.listArtifacts.mockResolvedValue({ artifacts: [] });
    api.uploadArtifact.mockResolvedValue({ id: "art-new", name: "Report.docx", format: "docx" });
    api.createArtifactEditorSession.mockResolvedValue({ actionUrl: "http://collabora/edit", formParameters: { access_token: "t" } });
    const onDirty = await render(file("Report.docx"));
    const input = document.querySelector("input") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "v2");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    HTMLFormElement.prototype.requestSubmit = vi.fn();
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Edit with OpenOffice")!;
    await act(async () => button.click());
    expect(api.uploadArtifact).toHaveBeenCalledWith("c1", "i1", expect.any(File), "v2");
    expect(api.createArtifactEditorSession).toHaveBeenCalledWith("c1", "art-new", "v2");
    const frame = document.querySelector('[data-testid="document-panel-office-frame"]') as HTMLIFrameElement;
    expect(frame).not.toBeNull();
    expect(document.querySelector('form[action="http://collabora/edit"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { MessageId: "Doc_ModifiedStatus", Values: { Modified: true } },
          source: frame.contentWindow,
        }),
      );
    });
    expect(onDirty).toHaveBeenLastCalledWith("attachment:a1", true);
    vi.unstubAllGlobals();
  });

  it("shows an error when an attachment has no content to import", async () => {
    api.listArtifacts.mockResolvedValue({ artifacts: [] });
    await render({ id: "attachment:a2", title: "Sheet.xlsx", issue, downloadPath: null, contentPath: null } as never);
    const input = document.querySelector("input") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "v1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Edit with OpenOffice")!;
    await act(async () => button.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("no content");
    expect(api.createArtifactEditorSession).not.toHaveBeenCalled();
  });

  async function openWithVersionName(name: string) {
    const input = document.querySelector("input") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    HTMLFormElement.prototype.requestSubmit = vi.fn();
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Edit with OpenOffice")!;
    await act(async () => button.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }

  it("reopens the existing versioned file after a reload instead of importing again", async () => {
    api.listArtifacts.mockResolvedValue({ artifacts: [{ id: "art-old", name: "Again.docx" }] });
    api.createArtifactEditorSession.mockResolvedValue({ actionUrl: "http://collabora/edit", formParameters: {} });
    await render(file("Again.docx", "attachment:reload1"));
    await openWithVersionName("v3");
    expect(api.uploadArtifact).not.toHaveBeenCalled();
    expect(api.createArtifactEditorSession).toHaveBeenCalledWith("c1", "art-old", "v3");
  });

  it("stops when several versioned files share the name", async () => {
    api.listArtifacts.mockResolvedValue({
      artifacts: [
        { id: "x1", name: "Dup.docx" },
        { id: "x2", name: "Dup.docx" },
      ],
    });
    await render(file("Dup.docx", "attachment:dup1"));
    await openWithVersionName("v1");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Several versioned files");
    expect(api.uploadArtifact).not.toHaveBeenCalled();
    expect(api.createArtifactEditorSession).not.toHaveBeenCalled();
  });
});
