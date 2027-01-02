// @vitest-environment jsdom

import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MissingEvidenceRequirement } from "@paperclipai/shared";
import { IssueEvidenceRefusalDialog, type EvidenceRefusalStatus } from "./IssueEvidenceRefusalDialog";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
    open ? <div data-slot="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: React.ReactNode }) => <footer>{children}</footer>,
  DialogHeader: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
  DialogTitle: ({ children }: { children?: React.ReactNode }) => <h2>{children}</h2>,
}));

const missing: MissingEvidenceRequirement[] = [
  { key: "packaging", label: "Ảnh đóng gói", have: 0, need: 2 },
  { key: "checklist", label: "Biên bản kiểm tra", have: 1, need: 1 },
];
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

function renderDialog(
  props: { status?: EvidenceRefusalStatus; canOverride?: boolean; onOverride?: (reason: string) => void } = {},
) {
  flushSync(() => {
    root.render(
      <IssueEvidenceRefusalDialog
        open
        status={props.status ?? "done"}
        missing={missing}
        canOverride={props.canOverride ?? false}
        onClose={() => {}}
        onOverride={props.onOverride ?? (() => {})}
      />,
    );
  });
}
const buttonByText = (text: string) =>
  [...container.querySelectorAll("button")].find((el) => el.textContent?.trim() === text);
function typeReason(value: string) {
  const textarea = container.querySelector("textarea")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("IssueEvidenceRefusalDialog", () => {
  it("lists each missing item and titles a refused close", () => {
    renderDialog();
    expect(container.querySelector("h2")?.textContent).toBe("Chưa đóng được Issue");
    expect(container.textContent).toContain("Ảnh đóng gói: có 0, cần 2");
    expect(container.textContent).toContain("Biên bản kiểm tra: có 1, cần 1");
  });
  it("titles a refused start and never offers the override field", () => {
    renderDialog({ status: "in_progress", canOverride: true });
    expect(container.querySelector("h2")?.textContent).toBe("Chưa bắt đầu được Issue");
    expect(container.textContent).not.toContain("Lý do đóng khi thiếu bằng chứng");
    expect(buttonByText("Vẫn đóng")).toBeUndefined();
  });
  it("hides the override field and button from an operator", () => {
    renderDialog({ canOverride: false });
    expect(container.textContent).not.toContain("Lý do đóng khi thiếu bằng chứng");
    expect(container.querySelector("textarea")).toBeNull();
    expect(buttonByText("Vẫn đóng")).toBeUndefined();
  });
  it("lets an owner override and keeps the button disabled for a 9-character reason", () => {
    const onOverride = vi.fn();
    renderDialog({ canOverride: true, onOverride });
    expect(container.textContent).toContain("Lý do đóng khi thiếu bằng chứng");
    const confirm = buttonByText("Vẫn đóng") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    typeReason("  123456789  ");
    expect(confirm.disabled).toBe(true);
    typeReason("  đã kiểm tra đủ  ");
    expect(confirm.disabled).toBe(false);
    flushSync(() => confirm.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onOverride).toHaveBeenCalledWith("đã kiểm tra đủ");
  });
  it("keeps the typed reason and shows the server message when the retry fails", () => {
    function Harness() {
      const [error, setError] = useState<string | null>(null);
      return (
        <IssueEvidenceRefusalDialog
          open
          status="done"
          missing={missing}
          canOverride
          error={error}
          onClose={() => {}}
          onOverride={() => setError("Only a company owner or admin can override missing evidence")}
        />
      );
    }
    flushSync(() => root.render(<Harness />));
    typeReason("đã kiểm tra đủ");
    flushSync(() => buttonByText("Vẫn đóng")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("đã kiểm tra đủ");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Only a company owner or admin can override missing evidence",
    );
  });
});
