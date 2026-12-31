// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { ThemeProvider } from "../context/ThemeContext";
import { appendCapped, MAX_LIVE_EVENTS } from "../lib/live-log-buffer";
import type { HeartbeatRunEvent } from "@paperclipai/shared";
import {
  formatPromptForDisplay,
  PROMPT_PREVIEW_CHARS,
  retainAdapterInvokePayload,
  RunInvocationCard,
} from "../pages/AgentDetail";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_PAYLOAD = {
  adapterType: "claude_local",
  cwd: "/tmp/workspace",
  command: "claude",
  commandArgs: ["--dangerously-skip-permissions"],
  commandNotes: ["Prompt is piped to claude via stdin."],
  context: { triggeredBy: "board" },
  env: { ANTHROPIC_API_KEY: "***REDACTED***" },
};

function renderStatic(payload: Record<string, unknown> | null, censorUsernameInLogs = false) {
  return renderToStaticMarkup(
    <ThemeProvider>
      <RunInvocationCard payload={payload} censorUsernameInLogs={censorUsernameInLogs} />
    </ThemeProvider>,
  );
}

describe("RunInvocationCard", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;
  });

  function renderInteractive(payload: Record<string, unknown> | null, censorUsernameInLogs = false) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <ThemeProvider>
          <RunInvocationCard payload={payload} censorUsernameInLogs={censorUsernameInLogs} />
        </ThemeProvider>,
      );
    });
    return container;
  }

  it("shows the prompt outside the collapsed details block", () => {
    const html = renderStatic({
      ...BASE_PAYLOAD,
      prompt: "very long prompt body",
    });

    expect(html).toContain("Invocation");
    expect(html).toContain("Adapter:");
    expect(html).toContain("Working dir:");
    expect(html).toContain("Prompt");
    expect(html).toContain("very long prompt body");
    expect(html).toContain("21 characters");
    expect(html).toContain("Details");
    expect(html).not.toContain("Command:");
    expect(html).not.toContain("Prompt is piped to claude via stdin.");
    expect(html).not.toContain("ANTHROPIC_API_KEY");
    expect(html).not.toContain("triggeredBy");
  });

  it("starts a long prompt shortened and shows the full character count", () => {
    const longPrompt = `start-marker ${"x".repeat(PROMPT_PREVIEW_CHARS)} tail-marker-never-shown`;
    const html = renderStatic({ ...BASE_PAYLOAD, prompt: longPrompt });

    expect(html).toContain(longPrompt.slice(0, PROMPT_PREVIEW_CHARS));
    expect(html).not.toContain("tail-marker-never-shown");
    expect(html).toContain("…");
    expect(html).toContain("Show full prompt");
    expect(html).toContain(`${longPrompt.length} characters`);
  });

  it("shows the whole prompt after using the show-full control", () => {
    const longPrompt = `start-marker ${"x".repeat(PROMPT_PREVIEW_CHARS)} tail-marker-shown-on-expand`;
    const el = renderInteractive({ ...BASE_PAYLOAD, prompt: longPrompt });

    expect(el.textContent).not.toContain("tail-marker-shown-on-expand");

    const button = Array.from(el.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes("Show full prompt"),
    );
    expect(button).toBeTruthy();

    act(() => {
      button?.click();
    });

    expect(el.textContent).toContain("tail-marker-shown-on-expand");
    expect(el.textContent).toContain("Show shortened prompt");
    expect(el.textContent).toContain(`${longPrompt.length} characters`);
  });

  it("shows prompt metrics with readable labels next to the prompt", () => {
    const html = renderStatic({
      ...BASE_PAYLOAD,
      prompt: "short prompt",
      promptMetrics: {
        promptChars: 1234,
        heartbeatPromptChars: 567,
        runtimeNoteChars: 89,
        ignoredNonNumber: "oops",
      },
    });

    expect(html).toContain("Prompt characters");
    expect(html).toContain("1234");
    expect(html).toContain("Heartbeat prompt characters");
    expect(html).toContain("567");
    expect(html).toContain("Runtime note characters");
    expect(html).toContain("89");
    expect(html).not.toContain("ignoredNonNumber");
    // Details stays collapsed: command and environment are still hidden.
    expect(html).not.toContain("Command:");
    expect(html).not.toContain("ANTHROPIC_API_KEY");
  });

  it("says the prompt was not captured when it is missing", () => {
    const html = renderStatic({ ...BASE_PAYLOAD, prompt: "" });

    expect(html).toContain("Prompt: not captured for this adapter");
    expect(html).not.toContain("<pre");
  });

  it("says the prompt was not captured when there is no invocation payload", () => {
    const html = renderStatic(null);

    expect(html).toContain("Invocation");
    expect(html).toContain("Prompt: not captured for this adapter");
    expect(html).not.toContain("Details");
    expect(html).not.toContain("<pre");
  });

  it("redacts username paths in both the shortened and the full prompt", () => {
    const prompt = `/home/alice/projects/workspace ${"x".repeat(PROMPT_PREVIEW_CHARS)} tail-marker-secret`;
    const redacted = formatPromptForDisplay(prompt, true);
    expect(redacted).toContain("/home/a****/projects/workspace");
    expect(redacted).not.toContain("alice");
    expect(redacted).toContain("tail-marker-secret");

    const shortenedHtml = renderStatic({ ...BASE_PAYLOAD, prompt }, true);
    expect(shortenedHtml).toContain("/home/a****/projects/workspace");
    expect(shortenedHtml).not.toContain("alice");
    expect(shortenedHtml).not.toContain("tail-marker-secret");

    const el = renderInteractive({ ...BASE_PAYLOAD, prompt }, true);
    expect(el.textContent).toContain("/home/a****/projects/workspace");
    expect(el.textContent).not.toContain("alice");
    expect(el.textContent).not.toContain("tail-marker-secret");

    const button = Array.from(el.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes("Show full prompt"),
    );
    expect(button).toBeTruthy();

    act(() => {
      button?.click();
    });

    expect(el.textContent).toContain("/home/a****/projects/workspace");
    expect(el.textContent).not.toContain("alice");
    expect(el.textContent).toContain("tail-marker-secret");
  });

  it("keeps the adapter.invoke prompt after a long live run drops it from the capped tail", () => {
    const makeEvent = (
      seq: number,
      eventType: string,
      payload: Record<string, unknown>,
    ): HeartbeatRunEvent => ({
      id: seq,
      companyId: "company-1",
      runId: "run-1",
      agentId: "agent-1",
      seq,
      eventType,
      stream: null,
      level: null,
      color: null,
      message: null,
      payload,
      createdAt: new Date(),
    });

    const invokeEvent = makeEvent(1, "adapter.invoke", {
      adapterType: "codex_local",
      prompt: "recorded prompt survives the cap",
    });

    // First render sees the invoke event and retains its payload.
    let events = appendCapped<HeartbeatRunEvent>([], [invokeEvent], MAX_LIVE_EVENTS);
    const retained = retainAdapterInvokePayload(null, events);
    expect(retained).not.toBeNull();

    // A long live run streams past the cap, pushing adapter.invoke out of `events`.
    const later = Array.from({ length: MAX_LIVE_EVENTS + 25 }, (_, index) =>
      makeEvent(index + 2, "adapter.stdout", { text: `line ${index}` }),
    );
    events = appendCapped(events, later, MAX_LIVE_EVENTS);
    expect(events.some((event) => event.eventType === "adapter.invoke")).toBe(false);

    // The retained payload still carries the prompt, so the card does not claim
    // it was not captured.
    const afterCap = retainAdapterInvokePayload(retained, events);
    expect(afterCap).toBe(retained);
    expect(formatPromptForDisplay(afterCap?.prompt, false)).toBe("recorded prompt survives the cap");
    const html = renderStatic(afterCap);
    expect(html).toContain("recorded prompt survives the cap");
    expect(html).not.toContain("Prompt: not captured for this adapter");

    // With no invoke event ever seen, the payload stays null ("not captured").
    expect(retainAdapterInvokePayload(null, later)).toBeNull();
  });
});
