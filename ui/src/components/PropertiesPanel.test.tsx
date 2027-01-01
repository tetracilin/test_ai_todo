// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PropertiesPanel } from "./PropertiesPanel";

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

const mockPanelState = vi.hoisted(() => ({
  panelContent: null as unknown,
  panelVisible: true,
  documentPanelOpen: false,
}));

vi.mock("../context/PanelContext", () => ({
  usePanel: () => ({
    panelContent: mockPanelState.panelContent,
    panelVisible: mockPanelState.panelVisible,
    documentPanelOpen: mockPanelState.documentPanelOpen,
    openPanel: vi.fn(),
    closePanel: vi.fn(),
    setPanelVisible: vi.fn(),
    togglePanelVisible: vi.fn(),
    setDocumentPanelOpen: vi.fn(),
  }),
}));

async function flushReact() {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  flushSync(() => {});
}

describe("PropertiesPanel", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  async function renderPanel({ panelVisible = true, remount = true }: { panelVisible?: boolean; remount?: boolean } = {}) {
    if (root && remount) { flushSync(() => root?.unmount()); root = null; }
    mockPanelState.panelContent = <div data-testid="panel-content">content</div>;
    mockPanelState.panelVisible = panelVisible;
    root = root ?? createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <PropertiesPanel />
        </QueryClientProvider>,
      );
    });
    await flushReact();
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    window.localStorage.clear();
  });

  afterEach(() => {
    flushSync(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    vi.clearAllMocks();
  });

  describe("classic task interface compatibility override (legacy panel)", () => {
    beforeEach(() => {
      mockInstanceSettingsApi.getExperimental.mockResolvedValue({
        enableTaskChatRedesign: true,
        enableClassicTaskInterface: true,
      });
    });

    it("renders the fixed-width panel with no grip and no maximize button", async () => {
      await renderPanel();
      const aside = container.querySelector("aside");
      expect(aside).not.toBeNull();
      expect(aside!.style.width).toBe("320px");
      expect(aside!.querySelector('[role="separator"]')).toBeNull();
      expect(container.querySelector('[aria-label="Maximize panel"]')).toBeNull();
      // Inner wrapper keeps the hardcoded width classes exactly as today.
      expect(aside!.querySelector(".w-80")).not.toBeNull();
    });

    it("collapses to width 0 when the panel is hidden", async () => {
      await renderPanel({ panelVisible: false });
      const aside = container.querySelector("aside");
      expect(aside!.style.width).toBe("0px");
      expect(aside!.style.opacity).toBe("0");
    });
  });

  describe("Task Chat Redesign on (resizable pane)", () => {
    beforeEach(() => {
      mockInstanceSettingsApi.getExperimental.mockResolvedValue({
        enableTaskChatRedesign: true,
        enableClassicTaskInterface: false,
      });
    });

    it("renders the default 360px width with a drag grip and a maximize button", async () => {
      await renderPanel();
      const aside = container.querySelector("aside");
      expect(aside).not.toBeNull();
      expect(aside!.style.width).toBe("360px");
      expect(aside!.querySelector('[role="separator"][aria-label="Resize panel"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="Maximize panel"]')).not.toBeNull();
      const inner = aside!.querySelector<HTMLDivElement>(":scope > div:not([role])");
      expect(inner!.style.width).toBe("360px");
      expect(inner!.style.minWidth).toBe("360px");
    });

    it("restores a remembered width from localStorage (clamped to the minimum)", async () => {
      window.localStorage.setItem("taskChatRedesign.propertiesPaneWidth", "300");
      await renderPanel();
      expect(container.querySelector("aside")!.style.width).toBe("300px");
    });

    it("clamps a stored width below the 300px minimum", async () => {
      window.localStorage.setItem("taskChatRedesign.propertiesPaneWidth", "100");
      await renderPanel();
      expect(container.querySelector("aside")!.style.width).toBe("300px");
    });

    it("falls back to the default width when the stored value is garbage", async () => {
      window.localStorage.setItem("taskChatRedesign.propertiesPaneWidth", "not-a-number");
      await renderPanel();
      expect(container.querySelector("aside")!.style.width).toBe("360px");
    });

    it("supports keyboard resizing with an announced current width", async () => {
      await renderPanel();
      const grip = container.querySelector<HTMLDivElement>('[role="separator"][aria-label="Resize panel"]');
      expect(grip?.getAttribute("tabindex")).toBe("0");
      expect(grip?.getAttribute("aria-valuenow")).toBe("360");
      grip!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await flushReact();
      expect(container.querySelector("aside")!.style.width).toBe("380px");
      expect(grip?.getAttribute("aria-valuenow")).toBe("380");
      expect(window.localStorage.getItem("taskChatRedesign.propertiesPaneWidth")).toBe("380");
    });

    it("keeps the collapse-to-0 behavior when the panel is hidden", async () => {
      await renderPanel({ panelVisible: false });
      const aside = container.querySelector("aside");
      expect(aside!.style.width).toBe("0px");
      expect(aside!.style.opacity).toBe("0");
      // No grip while hidden.
      expect(aside!.querySelector('[role="separator"]')).toBeNull();
    });

    it("hides itself without unmounting while the document panel is open and returns afterwards", async () => {
      await renderPanel();
      const aside = container.querySelector("aside")!;
      mockPanelState.documentPanelOpen = true; await renderPanel({ remount: false });
      expect(container.querySelector("aside")).toBe(aside); expect(aside.style.display).toBe("none");
      expect(aside.querySelector('[data-testid="panel-content"]')).not.toBeNull();
      mockPanelState.documentPanelOpen = false; await renderPanel({ remount: false });
      expect(container.querySelector("aside")).toBe(aside); expect(aside.style.display).toBe("");
    });

    it("keeps 560px for the task by measuring the row beside the sidebar", async () => {
      const original = window.innerWidth;
      Object.defineProperty(window, "innerWidth", { value: 1264, configurable: true });
      window.localStorage.setItem("taskChatRedesign.propertiesPaneWidth", "600");
      container.getBoundingClientRect = () => ({ width: 1024 }) as DOMRect;
      try { await renderPanel(); expect(container.querySelector("aside")!.style.width).toBe("464px"); }
      finally { Object.defineProperty(window, "innerWidth", { value: original, configurable: true }); }
    });
  });
});
