// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentPanelEditor } from "./DocumentPanelEditor";
import { OFFICE_EDITOR_DISABLED_NOTE, panelEditorKind } from "./DocumentPanelOfficeEditor";
import { OfficeEditorEmbed, readEditorMessage, readModifiedMessage } from "./OfficeEditorEmbed";

const api = vi.hoisted(() => ({
  uploadArtifact: vi.fn(),
  listArtifacts: vi.fn(),
  createArtifactEditorSession: vi.fn(),
  listDocuments: vi.fn(),
  getDocument: vi.fn(),
  upsertDocument: vi.fn(),
}));
vi.mock("../api/issues", () => ({ issuesApi: api }));

const auth = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../api/auth", () => ({ authApi: auth }));

const health = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../api/health", () => ({ healthApi: health }));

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
  auth.getSession.mockReset();
  health.get.mockReset();
});

beforeEach(() => {
  health.get.mockResolvedValue({ status: "ok", features: { officeEditorEnabled: true } });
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

describe("readEditorMessage", () => {
  it("reads save results, expired tokens and loading status", () => {
    expect(readEditorMessage({ MessageId: "Action_Save_Resp", Values: { success: false } })).toEqual({ kind: "save", success: false });
    expect(readEditorMessage({ MessageId: "Action_Save_Resp", Values: { success: true } })).toEqual({ kind: "save", success: true });
    expect(readEditorMessage({ MessageId: "Action_Save_Resp", Values: { success: false, result: "unmodified" } })).toEqual({ kind: "save", success: true });
    expect(readEditorMessage({ MessageId: "App_TokenExpired" })).toEqual({ kind: "token-expired" });
    expect(readEditorMessage({ MessageId: "App_LoadingStatus", Values: { Status: "Initialized" } })).toEqual({ kind: "loading", status: "Initialized" });
    expect(readEditorMessage({ MessageId: "Action_Save_Resp", Values: {} })).toBeNull();
  });
});

describe("OfficeEditorEmbed save messages", () => {
  const session = { actionUrl: "http://collabora/edit", formParameters: { access_token: "t" } };

  async function renderEmbed() {
    HTMLFormElement.prototype.requestSubmit = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    await act(async () => {
      createRoot(container).render(<OfficeEditorEmbed session={session} artifactName="Report.docx" />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    return container.querySelector('[data-testid="artifact-editor-frame"]') as HTMLIFrameElement;
  }

  async function send(frame: HTMLIFrameElement, data: unknown, options: { origin?: string; source?: Window | null } = {}) {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data,
          origin: options.origin ?? "http://collabora",
          source: "source" in options ? options.source : frame.contentWindow,
        }),
      );
    });
  }

  it("shows an alert above the editor when the editor reports a failed save", async () => {
    auth.getSession.mockResolvedValue({ user: { id: "u1" }, session: { id: "s1" } });
    const frame = await renderEmbed();
    await send(frame, { MessageId: "Action_Save_Resp", Values: { success: false, errorMsg: "refused" } });
    await act(async () => {
      await Promise.resolve();
    });
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("The last changes are not saved");
    expect(alert!.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says the login ended, offers to sign in and keeps the editor in place", async () => {
    const frame = await renderEmbed();
    await send(frame, { MessageId: "App_TokenExpired" });
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("no longer signed in");
    expect(alert?.textContent).toContain("last changes are not saved");
    const link = alert?.querySelector("a");
    expect(link?.textContent).toContain("Sign in");
    expect(link?.getAttribute("href")).toContain("/auth?next=");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(link?.getAttribute("rel")).toContain("noreferrer");
    expect(document.querySelector('[data-testid="artifact-editor-frame"]')).toBe(frame);
  });

  it("shows the signed-out message when a failed save finds no login session", async () => {
    auth.getSession.mockResolvedValue(null);
    const frame = await renderEmbed();
    await send(frame, { MessageId: "Action_Save_Resp", Values: { success: false } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("no longer signed in");
  });

  it("clears the message after the next successful save", async () => {
    auth.getSession.mockResolvedValue({ user: { id: "u1" }, session: { id: "s1" } });
    const frame = await renderEmbed();
    await send(frame, { MessageId: "Action_Save_Resp", Values: { success: false } });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await send(frame, { MessageId: "Action_Save_Resp", Values: { success: true } });
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("ignores failed-save messages from a wrong origin or window", async () => {
    auth.getSession.mockResolvedValue({ user: { id: "u1" }, session: { id: "s1" } });
    const frame = await renderEmbed();
    await send(frame, { MessageId: "Action_Save_Resp", Values: { success: false } }, { origin: "https://evil.example" });
    await send(frame, { MessageId: "App_TokenExpired" }, { origin: "https://evil.example" });
    await send(frame, { MessageId: "Action_Save_Resp", Values: { success: false } }, { source: window });
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it("tells the editor it is ready to receive messages when the frame loads", async () => {
    const frame = await renderEmbed();
    const postMessage = vi.fn();
    Object.defineProperty(frame, "contentWindow", { value: { postMessage }, configurable: true });
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
    });
    expect(postMessage).toHaveBeenCalledWith(expect.any(String), "http://collabora");
    const payload = JSON.parse(postMessage.mock.calls[0][0] as string);
    expect(payload.MessageId).toBe("Host_PostmessageReady");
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
          origin: "http://collabora",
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

describe("DocumentPanelEditor when the office editor is off", () => {
  const editButton = () =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Edit with OpenOffice");

  it("shows the note instead of the button and version name when the flag is off", async () => {
    health.get.mockResolvedValue({ status: "ok" });
    await render(file("Off.docx", "attachment:off1"));
    expect(document.body.textContent).toContain(OFFICE_EDITOR_DISABLED_NOTE);
    expect(editButton()).toBeUndefined();
    expect(document.querySelector("input")).toBeNull();
    expect(api.createArtifactEditorSession).not.toHaveBeenCalled();
  });

  it("shows the button and version name when the flag is true", async () => {
    health.get.mockResolvedValue({ status: "ok", features: { officeEditorEnabled: true } });
    await render(file("On.docx", "attachment:on1"));
    expect(editButton()).toBeDefined();
    expect(document.querySelector("input")).not.toBeNull();
    expect(document.body.textContent).not.toContain(OFFICE_EDITOR_DISABLED_NOTE);
  });

  it("shows the button while health is still loading", async () => {
    health.get.mockReturnValue(new Promise(() => {}));
    await render(file("Loading.docx", "attachment:loading1"));
    expect(editButton()).toBeDefined();
    expect(document.body.textContent).not.toContain(OFFICE_EDITOR_DISABLED_NOTE);
  });

  it("shows the server message when the editor is turned off with 503 office_editor_disabled", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(["x"]) }));
    api.listArtifacts.mockResolvedValue({ artifacts: [] });
    api.uploadArtifact.mockResolvedValue({ id: "art-off", name: "Server.docx", format: "docx" });
    api.createArtifactEditorSession.mockRejectedValue(
      Object.assign(new Error("The Word and Excel editor is not turned on on this server."), {
        status: 503,
        body: { error: "The Word and Excel editor is not turned on on this server.", code: "office_editor_disabled" },
      }),
    );
    await render(file("Server.docx", "attachment:server1"));
    const input = document.querySelector("input") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "v1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => editButton()!.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "The Word and Excel editor is not turned on on this server.",
    );
    vi.unstubAllGlobals();
  });
});
