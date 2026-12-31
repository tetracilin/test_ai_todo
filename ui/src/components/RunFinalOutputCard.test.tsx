// @vitest-environment jsdom

import type { AnchorHTMLAttributes, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HeartbeatRun } from "@paperclipai/shared";
import { ThemeProvider } from "../context/ThemeContext";
import {
  FINAL_OUTPUT_PREVIEW_CHARS,
  formatFinalOutputForDisplay,
  resolveCensorUsernameInLogs,
  RunFinalOutputCard,
  RunSummaryMetrics,
} from "../pages/AgentDetail";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
  useCaseHref: () => (caseId: string) => `/cases/${caseId}`,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type RunOverrides = { resultJson?: unknown; usageJson?: unknown };

function makeRun(status: HeartbeatRun["status"], overrides: RunOverrides = {}): HeartbeatRun {
  return {
    id: "run-1", companyId: "company-1", agentId: "agent-1", status,
    resultJson: null, usageJson: null, ...overrides,
  } as unknown as HeartbeatRun;
}

function withProviders(node: ReactNode, client = new QueryClient()) {
  return (
    <QueryClientProvider client={client}><ThemeProvider>{node}</ThemeProvider></QueryClientProvider>
  );
}

function renderOutputStatic(run: HeartbeatRun, censorUsernameInLogs = false) {
  const card = <RunFinalOutputCard run={run} censorUsernameInLogs={censorUsernameInLogs} />;
  return renderToStaticMarkup(withProviders(card));
}

function renderMetricsStatic(run: HeartbeatRun) {
  return renderToStaticMarkup(withProviders(<RunSummaryMetrics run={run} />));
}

describe("RunFinalOutputCard", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  function renderOutputInteractive(run: HeartbeatRun, censorUsernameInLogs = false) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      const card = <RunFinalOutputCard run={run} censorUsernameInLogs={censorUsernameInLogs} />;
      root?.render(withProviders(card));
    });
    return container;
  }

  function findButton(el: HTMLElement, label: string) {
    const button = Array.from(el.querySelectorAll("button")).find((c) => c.textContent?.includes(label));
    expect(button).toBeTruthy();
    return button as HTMLButtonElement;
  }

  it("shows the final output from resultJson.summary as markdown, falling back to result", () => {
    const html = renderOutputStatic(
      makeRun("succeeded", { resultJson: { summary: "**Shipped** the change" } }),
    );
    expect(html).toContain("Final output");
    expect(html).toContain("<strong>Shipped</strong>");
    expect(html).not.toContain("not captured");

    const fallback = renderOutputStatic(
      makeRun("succeeded", { resultJson: { summary: "", result: "Plain fallback output" } }),
    );
    expect(fallback).toContain("Plain fallback output");
    expect(fallback).not.toContain("not captured");
  });

  it("prefers the longer result over a shortened summary copy", () => {
    const html = renderOutputStatic(
      makeRun("succeeded", {
        resultJson: { summary: "Short summary", result: "Short summary with the full answer tail" },
      }),
    );
    expect(html).toContain("Short summary with the full answer tail");
    expect(formatFinalOutputForDisplay({ summary: "Short", result: "Short and longer" }, false)).toBe(
      "Short and longer",
    );
  });

  it("starts a long final output shortened and shows all of it on demand", () => {
    const longOutput = `start-marker ${"x".repeat(FINAL_OUTPUT_PREVIEW_CHARS)} tail-marker-shown-on-expand`;
    const run = makeRun("succeeded", { resultJson: { summary: longOutput } });

    const html = renderOutputStatic(run);
    expect(html).toContain("start-marker");
    expect(html).not.toContain("tail-marker-shown-on-expand");
    expect(html).toContain("Show full output");
    expect(html).toContain(`${longOutput.length} characters`);

    const el = renderOutputInteractive(run);
    expect(el.textContent).not.toContain("tail-marker-shown-on-expand");
    act(() => findButton(el, "Show full output").click());
    expect(el.textContent).toContain("tail-marker-shown-on-expand");
    expect(el.textContent).toContain("Show shortened output");
  });

  it("says the final output was not captured when a finished run has none", () => {
    const html = renderOutputStatic(makeRun("failed", { resultJson: { exitCode: 1 } }));
    expect(html).toContain("Final output: not captured for this adapter");
  });

  it("shows neither text for a queued or running run", () => {
    const running = renderOutputStatic(makeRun("running", { resultJson: { summary: "still working" } }));
    expect(running).not.toContain("Final output");
    expect(running).not.toContain("not captured");
    expect(running).not.toContain("still working");

    const queued = renderOutputStatic(makeRun("queued"));
    expect(queued).not.toContain("Final output");
    expect(queued).not.toContain("not captured");
  });

  it("shows an output truncated notice when the run-detail response flags truncation", () => {
    const html = renderOutputStatic(
      makeRun("succeeded", {
        resultJson: {
          summary: "cut off at five hundred",
          truncated: true,
          truncationReason: "oversized_result_json",
        },
      }),
    );
    expect(html).toContain("Output truncated");
    expect(html).toContain("cut off at five hundred");
  });

  it("redacts username paths in both the shortened and the full output", () => {
    const longOutput = `/home/alice/projects/workspace ${"x".repeat(FINAL_OUTPUT_PREVIEW_CHARS)} tail-marker-secret`;
    const run = makeRun("succeeded", { resultJson: { summary: longOutput } });

    expect(formatFinalOutputForDisplay(run.resultJson, true)).toContain("/home/a****/projects/workspace");
    const shortenedHtml = renderOutputStatic(run, true);
    expect(shortenedHtml).not.toContain("alice");
    expect(shortenedHtml).not.toContain("tail-marker-secret");

    const el = renderOutputInteractive(run, true);
    expect(el.textContent).not.toContain("alice");
    expect(el.textContent).not.toContain("tail-marker-secret");
    act(() => findButton(el, "Show full output").click());
    expect(el.textContent).not.toContain("alice");
    expect(el.textContent).toContain("tail-marker-secret");
  });

  it("keeps redacting paths while the settings query is still pending", () => {
    expect(resolveCensorUsernameInLogs(undefined)).toBe(true);
    expect(resolveCensorUsernameInLogs(null)).toBe(true);
    expect(resolveCensorUsernameInLogs({ censorUsernameInLogs: true })).toBe(true);
    expect(resolveCensorUsernameInLogs({ censorUsernameInLogs: false })).toBe(false);

    const pending = resolveCensorUsernameInLogs(undefined);
    const html = renderOutputStatic(
      makeRun("succeeded", { resultJson: { summary: "wrote /home/alice/notes.md" } }),
      pending,
    );
    expect(html).not.toContain("alice");
    expect(html).toContain("/home/a****/notes.md");
  });
});

describe("RunSummaryMetrics", () => {
  it("says tokens and cost were not reported for a finished run without metrics", () => {
    const html = renderMetricsStatic(makeRun("succeeded"));
    expect(html).toContain("Tokens: not reported");
    expect(html).toContain("Cost: not reported");
  });

  it("does not show a reported zero as not reported", () => {
    const html = renderMetricsStatic(
      makeRun("succeeded", {
        usageJson: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 },
      }),
    );
    expect(html).not.toContain("not reported");
    expect(html).toContain("Input");
    expect(html).toContain("Output");
    expect(html).toContain("Cached");
    expect(html).toContain("$0.0000");
  });

  it("shows reported token and cost values", () => {
    const html = renderMetricsStatic(
      makeRun("succeeded", {
        usageJson: { inputTokens: 1200, outputTokens: 34, cachedInputTokens: 5, costUsd: 0.5 },
      }),
    );
    expect(html).not.toContain("not reported");
    expect(html).toContain("1.2k");
    expect(html).toContain("34");
    expect(html).toContain("$0.5000");
  });

  it("says only cost was not reported when tokens were reported", () => {
    const html = renderMetricsStatic(makeRun("succeeded", { usageJson: { inputTokens: 10, outputTokens: 2 } }));
    expect(html).not.toContain("Tokens: not reported");
    expect(html).toContain("Cost: not reported");
  });

  it("shows no metrics column for a running run without usage data", () => {
    const html = renderMetricsStatic(makeRun("running"));
    expect(html).not.toContain("Tokens");
    expect(html).not.toContain("Cost");
  });
});
