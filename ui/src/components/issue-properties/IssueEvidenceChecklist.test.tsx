// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { IssueEvidenceChecklist } from "./IssueEvidenceChecklist";

const requirementsApi = vi.hoisted(() => ({ list: vi.fn(), assignLink: vi.fn(), assignAttachment: vi.fn() }));
const issuesApi = vi.hoisted(() => ({ listEvidenceLinks: vi.fn(), listAttachments: vi.fn() }));
const templatesApi = vi.hoisted(() => ({ list: vi.fn(), apply: vi.fn() }));
vi.mock("@/api/issueEvidenceRequirements", () => ({ issueEvidenceRequirementsApi: requirementsApi }));
vi.mock("@/api/issues", () => ({ issuesApi }));
vi.mock("@/api/issueTemplates", () => ({ issueTemplatesApi: templatesApi }));

const template = {
  key: "goods-receipt", version: 1, title: "Nhập hàng", description: "Hồ sơ nhập hàng", approver: "pm",
  requirements: [{ key: "photo", label: "Ảnh đóng gói", minCount: 1, required: true, phase: "before_done" }],
};

const req = (o: Record<string, unknown> = {}) => ({ id: "req-photo", key: "photo", label: "Ảnh thi công", minCount: 1, required: true, phase: "before_done", filledCount: 0, missing: true, ...o });
const link = (o: Record<string, unknown> = {}) => ({ id: "link-1", issueId: "issue-1", requirementId: null, providerKey: "web", objectType: "link", externalId: "https://example.com/design", displayTitle: "Bản vẽ thiết kế", sanitizedCanonicalUrl: null, contentPath: null, contentType: null, source: "manual", createdAt: "2026-09-01T00:00:00.000Z", ...o });
const attachment = (o: Record<string, unknown> = {}) => ({ id: "attachment-1", requirementId: null, originalFilename: "photo.jpg", ...o });

async function flush() { await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); }
async function waitForAssertion(assertion: () => void, attempts = 40) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { assertion(); return; } catch (error) { lastError = error; await flush(); }
  }
  throw lastError;
}
function selectFor(container: HTMLElement, label: string) {
  const select = container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null;
  expect(select, `select ${label}`).not.toBeNull();
  return select!;
}
function choose(container: HTMLElement, label: string, value: string) {
  const select = selectFor(container, label);
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
function renderChecklist(container: HTMLDivElement) {
  const root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  flushSync(() => root.render(<QueryClientProvider client={queryClient}><IssueEvidenceChecklist companyId="company-1" issueId="issue-1" /></QueryClientProvider>));
  return root;
}
function clickRetry(container: HTMLElement) {
  const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Thử lại");
  flushSync(() => retry!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}
describe("IssueEvidenceChecklist", () => {
  let container: HTMLDivElement;
  beforeEach(() => {
    container = document.createElement("div"); document.body.appendChild(container);
    requirementsApi.list.mockResolvedValue({ items: [], complete: true });
    issuesApi.listEvidenceLinks.mockResolvedValue([]); issuesApi.listAttachments.mockResolvedValue([]);
    requirementsApi.assignLink.mockResolvedValue({ id: "link-1", issueId: "issue-1", requirementId: "req-photo" });
    requirementsApi.assignAttachment.mockResolvedValue({ id: "attachment-1", issueId: "issue-1", requirementId: null });
    templatesApi.list.mockReset();
    templatesApi.apply.mockReset();
    templatesApi.list.mockResolvedValue([template]);
    templatesApi.apply.mockResolvedValue({ templateKey: "goods-receipt", templateVersion: 1, addedKeys: ["photo"], items: [req({ key: "photo", label: "Ảnh đóng gói" })], complete: false });
  });
  afterEach(() => { vi.clearAllMocks(); container.remove(); });
  it("shows a full item with count, status and its assigned link", async () => {
    requirementsApi.list.mockResolvedValue({ items: [req({ minCount: 2, filledCount: 2, missing: false })], complete: true });
    issuesApi.listEvidenceLinks.mockResolvedValue([link({ requirementId: "req-photo" })]);
    const root = renderChecklist(container);
    await waitForAssertion(() => expect(container.textContent).toContain("Ảnh thi công"));
    expect(container.textContent).toContain("2/2"); expect(container.textContent).toContain("Đủ");
    expect(container.textContent).not.toContain("Còn thiếu"); expect(container.textContent).toContain("Bản vẽ thiết kế");
    expect([...container.querySelectorAll("p")].some((p) => p.textContent === "Chưa gắn vào mục nào")).toBe(false);
    expect(selectFor(container, "Bản vẽ thiết kế").value).toBe("req-photo"); flushSync(() => root.unmount());
  });
  it("shows a missing item, the remaining count and the before-start marker", async () => {
    requirementsApi.list.mockResolvedValue({ items: [req({ minCount: 3, filledCount: 1, phase: "before_start" }), req({ id: "req-report", label: "Biên bản nghiệm thu", minCount: 2 })], complete: false });
    const root = renderChecklist(container);
    await waitForAssertion(() => expect(container.textContent).toContain("Ảnh thi công"));
    expect(container.textContent).toContain("1/3"); expect(container.textContent).toContain("Còn thiếu 2");
    expect(container.textContent).toContain("Biên bản nghiệm thu"); expect(container.textContent?.split("Cần trước khi bắt đầu").length).toBe(2);
    flushSync(() => root.unmount());
  });
  it("shows an optional item as not required", async () => {
    requirementsApi.list.mockResolvedValue({ items: [req({ label: "Ảnh thêm", required: false, missing: false })], complete: true });
    const root = renderChecklist(container);
    await waitForAssertion(() => expect(container.textContent).toContain("Ảnh thêm"));
    expect(container.textContent).toContain("0/1"); expect(container.textContent).toContain("Không bắt buộc");
    expect(container.textContent).not.toContain("Còn thiếu"); expect(container.textContent).not.toContain("Đủ"); flushSync(() => root.unmount());
  });
  it("assigns an unassigned link to an item and reloads all three lists", async () => {
    requirementsApi.list.mockResolvedValue({ items: [req()], complete: false });
    issuesApi.listEvidenceLinks.mockResolvedValue([link()]);
    const root = renderChecklist(container); await waitForAssertion(() => expect(container.textContent).toContain("Chưa gắn vào mục nào"));
    requirementsApi.list.mockClear(); issuesApi.listEvidenceLinks.mockClear(); issuesApi.listAttachments.mockClear();
    choose(container, "Bản vẽ thiết kế", "req-photo");
    await waitForAssertion(() => expect(requirementsApi.assignLink).toHaveBeenCalledWith("issue-1", "link-1", "req-photo"));
    await waitForAssertion(() => { expect(requirementsApi.list).toHaveBeenCalled(); expect(issuesApi.listEvidenceLinks).toHaveBeenCalled(); expect(issuesApi.listAttachments).toHaveBeenCalled(); });
    flushSync(() => root.unmount());
  });
  it("clears an assigned attachment through the attachment route", async () => {
    requirementsApi.list.mockResolvedValue({ items: [req({ filledCount: 1, missing: false })], complete: true });
    issuesApi.listAttachments.mockResolvedValue([attachment({ requirementId: "req-photo" })]);
    const root = renderChecklist(container); await waitForAssertion(() => expect(selectFor(container, "photo.jpg").value).toBe("req-photo"));
    choose(container, "photo.jpg", "");
    await waitForAssertion(() => expect(requirementsApi.assignAttachment).toHaveBeenCalledWith("issue-1", "attachment-1", null));
    flushSync(() => root.unmount());
  });
  it("shows the server message in the row and keeps the old value on a 422 answer", async () => {
    requirementsApi.list.mockResolvedValue({ items: [req()], complete: false });
    issuesApi.listEvidenceLinks.mockResolvedValue([link()]);
    requirementsApi.assignLink.mockRejectedValue(new ApiError("Evidence requirement does not belong to this issue", 422, {}));
    const root = renderChecklist(container); await waitForAssertion(() => expect(container.textContent).toContain("Bản vẽ thiết kế"));
    choose(container, "Bản vẽ thiết kế", "req-photo");
    await waitForAssertion(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Evidence requirement does not belong to this issue"));
    expect(selectFor(container, "Bản vẽ thiết kế").value).toBe(""); flushSync(() => root.unmount());
  });
  it("shows the apply-template button when the Issue has no requirements", async () => {
    const root = renderChecklist(container); await waitForAssertion(() => expect(requirementsApi.list).toHaveBeenCalled());
    await flush();
    expect(container.textContent).toContain("Hồ sơ bắt buộc");
    const apply = [...container.querySelectorAll("button")].find((button) => button.textContent === "Áp dụng mẫu");
    expect(apply).not.toBeUndefined();
    expect(container.querySelector("select")).toBeNull();
    expect(templatesApi.list).not.toHaveBeenCalled();
    flushSync(() => root.unmount());
  });
  it("applies a template from an empty list, and a second apply keeps the list with no error", async () => {
    const items = [req({ key: "photo", label: "Ảnh đóng gói" })];
    const root = renderChecklist(container);
    await waitForAssertion(() => expect(container.textContent).toContain("Áp dụng mẫu"));
    const openButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Áp dụng mẫu");
    flushSync(() => openButton!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await waitForAssertion(() => expect(container.querySelector('select[aria-label="Mẫu hồ sơ"] option[value="goods-receipt"]')).not.toBeNull());
    expect(templatesApi.list).toHaveBeenCalledWith("company-1");
    choose(container, "Mẫu hồ sơ", "goods-receipt");
    expect(container.textContent).toContain("Hồ sơ nhập hàng");
    requirementsApi.list.mockResolvedValue({ items, complete: false });
    templatesApi.apply.mockResolvedValue({ templateKey: "goods-receipt", templateVersion: 1, addedKeys: ["photo"], items, complete: false });
    const applyButton = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Áp dụng");
    const rows = () => container.querySelectorAll("ul.space-y-2 > li");
    flushSync(() => applyButton()!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await waitForAssertion(() => expect(rows()).toHaveLength(1));
    expect(rows()[0].textContent).toContain("Ảnh đóng gói");
    expect(templatesApi.apply).toHaveBeenCalledWith("issue-1", "goods-receipt");
    // Same template again: the server adds nothing, so the list stays as it is and no error is shown.
    templatesApi.apply.mockResolvedValue({ templateKey: "goods-receipt", templateVersion: 1, addedKeys: [], items, complete: false });
    requirementsApi.list.mockClear();
    flushSync(() => applyButton()!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await waitForAssertion(() => expect(templatesApi.apply).toHaveBeenCalledTimes(2));
    await waitForAssertion(() => expect(requirementsApi.list).toHaveBeenCalled());
    await waitForAssertion(() => expect(rows()).toHaveLength(1));
    expect(rows()[0].textContent).toContain("Ảnh đóng gói");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    flushSync(() => root.unmount());
  });
  it("shows a load error with a retry action instead of hiding the checklist", async () => {
    requirementsApi.list.mockRejectedValueOnce(new ApiError("Issue not found", 404, null));
    requirementsApi.list.mockResolvedValue({ items: [req()], complete: false });
    const root = renderChecklist(container); await waitForAssertion(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Issue not found"));
    clickRetry(container);
    await waitForAssertion(() => expect(container.textContent).toContain("Ảnh thi công"));
    expect(requirementsApi.list).toHaveBeenCalledTimes(2); flushSync(() => root.unmount());
  });
  it("shows a load error with a retry action instead of hiding the filed links and attachments", async () => {
    requirementsApi.list.mockResolvedValue({ items: [req()], complete: false });
    issuesApi.listEvidenceLinks.mockRejectedValueOnce(new ApiError("Links unavailable", 500, null));
    issuesApi.listEvidenceLinks.mockResolvedValue([link()]);
    const root = renderChecklist(container);
    await waitForAssertion(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Links unavailable"));
    expect(container.querySelector("select")).toBeNull();
    clickRetry(container);
    await waitForAssertion(() => expect(selectFor(container, "Bản vẽ thiết kế").value).toBe(""));
    expect(issuesApi.listEvidenceLinks).toHaveBeenCalledTimes(2); flushSync(() => root.unmount());
  });
});
