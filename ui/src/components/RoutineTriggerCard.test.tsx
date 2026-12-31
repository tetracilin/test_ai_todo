// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutineTrigger } from "@paperclipai/shared";
import { RoutineTriggerCard } from "./RoutineTriggerCard";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function act(callback: () => void) {
  flushSync(callback);
}

function scheduleTrigger(timezone: string | null): RoutineTrigger {
  return {
    id: "trigger-1",
    kind: "schedule",
    label: "schedule",
    cronExpression: "0 9 * * 1,3,5",
    timezone,
  } as unknown as RoutineTrigger;
}

describe("RoutineTriggerCard", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
  });

  it("previews an existing schedule in the time zone saving will store", () => {
    const root = createRoot(container);
    act(() => {
      root.render(
        <RoutineTriggerCard
          trigger={scheduleTrigger("Asia/Ho_Chi_Minh")}
          onSave={vi.fn()}
          onRotate={vi.fn()}
          onDelete={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("Valid cron.");
    expect(container.textContent).toContain("09:00");
    expect(container.textContent).toContain("Asia/Ho_Chi_Minh");

    act(() => root.unmount());
  });
});
