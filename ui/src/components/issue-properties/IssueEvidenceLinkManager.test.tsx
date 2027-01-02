// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { IssueEvidenceChecklist } from "./IssueEvidenceChecklist";
import { IssueEvidenceLinkManager } from "./IssueEvidenceLinkManager";

const api = vi.hoisted(() => ({
  listAttachments: vi.fn(),
  listEvidenceLinks: vi.fn(),
  linkEvidence: vi.fn(),
  unlinkEvidence: vi.fn(),
  uploadEvidenceFile: vi.fn(),
}));
const requirementApi = vi.hoisted(() => ({ list: vi.fn(), assignLink: vi.fn(), assignAttachment: vi.fn() }));

// evidence_gate_enabled defaults to FALSE on a real company, so the gate wording is
// conditional. Both states are covered below.
const companies = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/api/issues", () => ({ issuesApi: api }));
vi.mock("@/api/companies", () => ({ companiesApi: companies }));
vi.mock("@/api/issueEvidenceRequirements", () => ({ issueEvidenceRequirementsApi: requirementApi }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div data-slot="dialog">{children}</div> : null,
  DialogContent: ({ children, className }: { children: React.ReactNode; className?: string }) => <div data-slot="dialog-content" className={className}>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children, className }: { children: React.ReactNode; className?: string }) => <footer className={className}>{children}</footer>,
  DialogHeader: ({ children, className }: { children: React.ReactNode; className?: string }) => <header className={className}>{children}</header>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

const links = [
  {
    id: "link-1", companyId: "company-1", issueId: "issue-1", externalObjectId: "object-1", source: "manual", createdAt: "2026-09-01T00:00:00.000Z",
    providerKey: "git", objectType: "commit", externalId: "a1b2c3d4e5f6", displayTitle: "commit a1b2c3d4e5f6", sanitizedCanonicalUrl: "https://github.com/org/repo/commit/a1b2c3d4e5f6",
    liveness: "unknown", statusCategory: "unknown", statusTone: "neutral", isTerminal: false,
  },
  {
    id: "link-2", companyId: "company-1", issueId: "issue-1", externalObjectId: "object-2", source: "bot", createdAt: "2026-09-01T00:00:00.000Z",
    providerKey: "nas", objectType: "path", externalId: "//nas/evidence/report.pdf", displayTitle: null, sanitizedCanonicalUrl: null,
    liveness: "unknown", statusCategory: "unknown", statusTone: "neutral", isTerminal: false,
  },
] as const;

const photoLink = { ...links[0], id: "link-3", externalObjectId: "object-3", providerKey: "minio", objectType: "file", externalId: "sha-photo", displayTitle: "photo.jpg", sanitizedCanonicalUrl: null, contentPath: "/api/issues/issue-1/evidence-links/link-3/content", contentType: "image/png" };
const pdfLink = { ...photoLink, id: "link-4", externalObjectId: "object-4", externalId: "sha-pdf", displayTitle: "report.pdf", contentType: "application/pdf", contentPath: "/api/issues/issue-1/evidence-links/link-4/content" };

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForAssertion(assertion: () => void, attempts = 40) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await flush();
    }
  }
  throw lastError;
}

/** The dialog's submit repeats the trigger's label, so clicks target the LAST match. */
function clickByText(container: HTMLElement, text: string) {
  const buttons = [...container.querySelectorAll("button")].filter((element) => element.textContent?.includes(text));
  expect(buttons.length, `button ${text}`).toBeGreaterThan(0);
  flushSync(() => buttons[buttons.length - 1]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

function typeInto(input: HTMLInputElement, value: string) {
  flushSync(() => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    valueSetter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function renderManager(container: HTMLDivElement, extra?: React.ReactNode) {
  const root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        {extra}
        <IssueEvidenceLinkManager companyId="company-1" issueId="issue-1" />
      </QueryClientProvider>,
    );
  });
  return root;
}

describe("IssueEvidenceLinkManager", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    api.listEvidenceLinks.mockResolvedValue(links);
    api.listAttachments.mockResolvedValue([{ id: "attachment-1" }]);
    api.linkEvidence.mockResolvedValue(links[0]);
    api.unlinkEvidence.mockResolvedValue({ ok: true });
    requirementApi.list.mockResolvedValue({ items: [], complete: true });
    // gate ON for the two tests that assert done-gate wording; the gate-off case overrides.
    companies.get.mockResolvedValue({ id: "company-1", evidenceGateEnabled: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    container.remove();
  });

  it("lists links with provider and provenance, and counts attachments into the gate total", async () => {
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("commit a1b2c3d4e5f6"));
    expect(container.textContent).toContain("Git commit");
    expect(container.textContent).toContain("Manual");
    // No displayTitle falls back to the recorded path, and provenance is per row.
    expect(container.textContent).toContain("//nas/evidence/report.pdf");
    expect(container.textContent).toContain("NAS path");
    expect(container.textContent).toContain("Bot");
    // 2 links + 1 attachment is what `countEvidenceForIssue` sums for the gate.
    await waitForAssertion(() => expect(container.textContent).toContain("3 evidence items counted by the done-gate"));
    flushSync(() => root.unmount());
  });

  it("shows an empty state naming the gate when nothing is filed", async () => {
    api.listEvidenceLinks.mockResolvedValue([]);
    api.listAttachments.mockResolvedValue([]);
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("No evidence links."));
    expect(container.textContent).toContain("the done-gate blocks this task");
    flushSync(() => root.unmount());
  });

  // Regression guard: an earlier version asserted done-gate wording unconditionally, so a
  // stock instance -- where companies.evidence_gate_enabled defaults to false -- told every
  // user their task was blocked when nothing blocked it.
  it("stays silent about the gate when the company has not enabled it", async () => {
    companies.get.mockResolvedValue({ id: "company-1", evidenceGateEnabled: false });
    api.listEvidenceLinks.mockResolvedValue([]);
    api.listAttachments.mockResolvedValue([]);
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("No evidence yet."));
    expect(container.textContent).not.toContain("done-gate");
    flushSync(() => root.unmount());
  });

  it("omits the gate clause from the count when the gate is off", async () => {
    companies.get.mockResolvedValue({ id: "company-1", evidenceGateEnabled: false });
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("evidence items"));
    expect(container.textContent).not.toContain("counted by the done-gate");
    flushSync(() => root.unmount());
  });

  it("surfaces a load failure instead of rendering an empty list", async () => {
    api.listEvidenceLinks.mockRejectedValue(new ApiError("Issue not found", 404, null));
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("Issue not found"));
    flushSync(() => root.unmount());
  });

  it("files a commit URL as a verified git descriptor", async () => {
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("commit a1b2c3d4e5f6"));
    clickByText(container, "Link evidence");
    const commitInput = container.querySelector("#evidence-commit") as HTMLInputElement;
    expect(commitInput).not.toBeNull();
    typeInto(commitInput, "https://github.com/org/repo/commit/deadbeef1234");
    clickByText(container, "Link evidence");
    await waitForAssertion(() => expect(api.linkEvidence).toHaveBeenCalledWith("issue-1", {
      providerKey: "git",
      objectType: "commit",
      externalId: "deadbeef1234",
      url: "https://github.com/org/repo/commit/deadbeef1234",
    }));
    flushSync(() => root.unmount());
  });

  it("explains that external storage is unconfigured when the upload route replies 501", async () => {
    api.uploadEvidenceFile.mockRejectedValue(
      new ApiError("External evidence storage is not configured for this instance", 501, null),
    );
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("commit a1b2c3d4e5f6"));
    clickByText(container, "Link evidence");
    clickByText(container, "Uploaded file");
    const fileInput = container.querySelector("input[type='file']") as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    Object.defineProperty(fileInput, "files", {
      value: [new File(["bytes"], "receipt.pdf", { type: "application/pdf" })],
    });
    flushSync(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
    clickByText(container, "Link evidence");
    await waitForAssertion(() =>
      expect(container.textContent).toContain("External evidence storage is not configured on this server"),
    );
    flushSync(() => root.unmount());
  });

  it("removes a link through the audited unlink route", async () => {
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("commit a1b2c3d4e5f6"));
    const remove = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Remove evidence commit a1b2c3d4e5f6",
    );
    expect(remove).toBeDefined();
    flushSync(() => remove!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await waitForAssertion(() => expect(api.unlinkEvidence).toHaveBeenCalledWith("issue-1", "link-1"));
    flushSync(() => root.unmount());
  });

  it("keeps a git commit row as an external link", async () => {
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("commit a1b2c3d4e5f6"));
    const open = container.querySelector('a[aria-label="Open commit a1b2c3d4e5f6"]');
    expect(open?.getAttribute("href")).toBe("https://github.com/org/repo/commit/a1b2c3d4e5f6");
    flushSync(() => root.unmount());
  });

  it("shows a stored image as a picture that opens the gallery", async () => {
    api.listEvidenceLinks.mockResolvedValue([photoLink]);
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.querySelector(`img[src="${photoLink.contentPath}"]`)).not.toBeNull());
    const enlarge = container.querySelector('button[aria-label="Enlarge photo.jpg"]');
    expect(enlarge).not.toBeNull();
    flushSync(() => enlarge!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await waitForAssertion(() => expect(document.body.textContent).toContain("1 / 1"));
    expect(document.body.querySelectorAll(`img[src="${photoLink.contentPath}"]`).length).toBeGreaterThanOrEqual(2);
    flushSync(() => root.unmount());
  });

  it("shows Open and Download for a stored PDF instead of a picture", async () => {
    api.listEvidenceLinks.mockResolvedValue([pdfLink]);
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("report.pdf"));
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('a[aria-label="Open report.pdf"]')?.getAttribute("href")).toBe(pdfLink.contentPath);
    expect(container.querySelector('a[aria-label="Download report.pdf"]')?.getAttribute("href")).toBe(
      `${pdfLink.contentPath}?download=1`,
    );
    flushSync(() => root.unmount());
  });

  it("falls back to the file links when an image fails to load", async () => {
    api.listEvidenceLinks.mockResolvedValue([photoLink]);
    const root = renderManager(container);
    let img: HTMLImageElement | null = null;
    await waitForAssertion(() => {
      img = container.querySelector(`img[src="${photoLink.contentPath}"]`);
      expect(img).not.toBeNull();
    });
    flushSync(() => img!.dispatchEvent(new Event("error")));
    await waitForAssertion(() => expect(container.querySelector("img")).toBeNull());
    expect(container.querySelector('a[aria-label="Download photo.jpg"]')).not.toBeNull();
    flushSync(() => root.unmount());
  });

  it("refuses a link address that is not http or https", async () => {
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("commit a1b2c3d4e5f6"));
    api.linkEvidence.mockClear();
    clickByText(container, "Link evidence");
    clickByText(container, "Liên kết");
    const urlInput = container.querySelector("#evidence-link-url") as HTMLInputElement;
    expect(urlInput).not.toBeNull();
    typeInto(urlInput, "ftp://example.com/file");
    clickByText(container, "Link evidence");
    await waitForAssertion(() =>
      expect(container.textContent).toContain("Địa chỉ phải bắt đầu bằng http:// hoặc https://"),
    );
    expect(api.linkEvidence).not.toHaveBeenCalled();
    flushSync(() => root.unmount());
  });

  it("refetches the evidence checklist counts after an assigned link is removed", async () => {
    requirementApi.list.mockResolvedValue({
      items: [{ id: "req-photo", key: "photo", label: "Ảnh thi công", minCount: 1, required: true, phase: "before_done", filledCount: 1, missing: false }],
      complete: true,
    });
    const root = renderManager(container, <IssueEvidenceChecklist issueId="issue-1" />);
    await waitForAssertion(() => expect(container.textContent).toContain("Ảnh thi công"));
    requirementApi.list.mockClear();
    const remove = [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Remove evidence commit a1b2c3d4e5f6");
    flushSync(() => remove!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await waitForAssertion(() => expect(requirementApi.list).toHaveBeenCalled());
    flushSync(() => root.unmount());
  });

  it("refuses a web address longer than 1024 characters instead of truncating the link identity", async () => {
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("commit a1b2c3d4e5f6"));
    api.linkEvidence.mockClear();
    clickByText(container, "Link evidence"); clickByText(container, "Liên kết");
    typeInto(container.querySelector("#evidence-link-url") as HTMLInputElement, `https://example.com/${"a".repeat(1005)}`);
    clickByText(container, "Link evidence");
    await waitForAssertion(() => expect(container.textContent).toContain("Địa chỉ dài hơn 1024 ký tự."));
    expect(api.linkEvidence).not.toHaveBeenCalled();
    flushSync(() => root.unmount());
  });

  it("files an http address through the fourth choice as a web link", async () => {
    const root = renderManager(container);
    await waitForAssertion(() => expect(container.textContent).toContain("commit a1b2c3d4e5f6"));
    clickByText(container, "Link evidence");
    clickByText(container, "Liên kết");
    const urlInput = container.querySelector("#evidence-link-url") as HTMLInputElement;
    typeInto(urlInput, "https://example.com/design/123");
    clickByText(container, "Link evidence");
    await waitForAssertion(() =>
      expect(api.linkEvidence).toHaveBeenCalledWith("issue-1", {
        providerKey: "web",
        objectType: "link",
        externalId: "https://example.com/design/123",
        url: "https://example.com/design/123",
      }),
    );
    flushSync(() => root.unmount());
  });
});
