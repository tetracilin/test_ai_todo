// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { parseAcpxStdoutLine } from "@paperclipai/adapter-utils/acpx-engine/ui";
import { buildTranscript, type RunLogChunk, type TranscriptEntry } from "../../adapters";
import type { ToolRunDecision } from "@paperclipai/shared";
import { ThemeProvider } from "../../context/ThemeContext";
import {
  RunTranscriptView,
  TranscriptPayload,
  TRANSCRIPT_PAYLOAD_LIMIT,
  formatToolDuration,
  keyTranscriptBlocks,
  normalizeTranscript,
} from "./RunTranscriptView";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function renderTranscript(entries: TranscriptEntry[]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <ThemeProvider>
        <RunTranscriptView entries={entries} />
      </ThemeProvider>,
    );
  });
  return {
    container,
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function findControl(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Control not found: ${label}`);
  return button;
}

function clickControl(container: HTMLElement, label: string) {
  const button = findControl(container, label);
  act(() => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("RunTranscriptView", () => {
  it("folds repeated tool_call status updates for the same toolUseId into one block", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "tool_call",
        ts: "2026-03-12T00:00:00.000Z",
        name: "read",
        toolUseId: "tool-1",
        input: { text: "read README.md", status: "pending" },
      },
      {
        kind: "tool_call",
        ts: "2026-03-12T00:00:01.000Z",
        name: "read",
        toolUseId: "tool-1",
        input: { status: "in_progress" },
      },
      {
        kind: "tool_call",
        ts: "2026-03-12T00:00:02.000Z",
        name: "search",
        toolUseId: "tool-2",
        input: { text: "grep TODO", status: "pending" },
      },
      {
        kind: "tool_result",
        ts: "2026-03-12T00:00:03.000Z",
        toolUseId: "tool-1",
        toolName: "read",
        content: "ok",
        isError: false,
      },
    ];

    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "tool_group",
      items: [
        {
          name: "Read",
          status: "completed",
          result: "ok",
          // Later status updates merge into the original input instead of
          // spawning duplicate "Running" cards.
          input: { text: "read README.md", status: "in_progress" },
        },
        { name: "Search", status: "running" },
      ],
    });
  });

  it("renders a streamed acpx tool call as a single card once completed", () => {
    const ts = "2026-03-12T00:00:00.000Z";
    const jsonLines = [
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-1", status: "pending", text: "read README.md" },
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-1", status: "in_progress", text: "read README.md" },
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-1", status: "completed", text: "ok" },
    ];
    const chunks: RunLogChunk[] = [
      { ts, stream: "stdout", chunk: jsonLines.map((line) => JSON.stringify(line)).join("\n") + "\n" },
    ];

    const entries = buildTranscript(chunks, parseAcpxStdoutLine);
    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "tool_group",
      items: [{ name: "Read", status: "completed", result: "ok" }],
    });
  });

  it("renders streamed acpx tool calls with input payloads as readable status cards", () => {
    const ts = "2026-03-12T00:00:00.000Z";
    const jsonLines = [
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-2", status: "running", input: { file: "README.md" } },
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-2", status: "in_progress", text: "opening file", input: { line: 1 } },
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-2", status: "completed", text: "ok" },
    ];
    const chunks: RunLogChunk[] = [
      { ts, stream: "stdout", chunk: jsonLines.map((line) => JSON.stringify(line)).join("\n") + "\n" },
    ];

    const entries = buildTranscript(chunks, parseAcpxStdoutLine);
    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "tool_group",
      items: [{ name: "Read", status: "completed", result: "ok" }],
    });
  });

  it("keeps running command stdout inside the command fold instead of a standalone stdout block", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "tool_call",
        ts: "2026-03-12T00:00:00.000Z",
        name: "command_execution",
        toolUseId: "cmd_1",
        input: { command: "ls -la" },
      },
      {
        kind: "stdout",
        ts: "2026-03-12T00:00:01.000Z",
        text: "file-a\nfile-b",
      },
    ];

    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "command_group",
      items: [{ result: "file-a\nfile-b", status: "running" }],
    });
  });

  it("renders assistant and thinking content as markdown in compact mode", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView
          density="compact"
          entries={[
            {
              kind: "assistant",
              ts: "2026-03-12T00:00:00.000Z",
              text: "Hello **world**",
            },
            {
              kind: "thinking",
              ts: "2026-03-12T00:00:01.000Z",
              text: "- first\n- second",
            },
          ]}
        />
      </ThemeProvider>,
    );

    expect(html).toContain("<strong>world</strong>");
    expect(html).toMatch(/<li[^>]*>first<\/li>/);
    expect(html).toMatch(/<li[^>]*>second<\/li>/);
  });

  it("hides saved-session resume skip stderr from nice mode normalization", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "stderr",
        ts: "2026-03-12T00:00:00.000Z",
        text: "[paperclip] Skipping saved session resume for task \"PAP-485\" because wake reason is issue_assigned.",
      },
      {
        kind: "assistant",
        ts: "2026-03-12T00:00:01.000Z",
        text: "Working on the task.",
      },
    ];

    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "message",
      role: "assistant",
      text: "Working on the task.",
    });
  });

  it("hides the informational adapter execution timeout notice from nice mode normalization", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "stderr",
        ts: "2026-03-12T00:00:00.000Z",
        text: "[paperclip] Adapter execution timeout: none (no adapter wall-clock timeout for this target; set adapterConfig.timeoutSec to add one).",
      },
      {
        kind: "stderr",
        ts: "2026-03-12T00:00:01.000Z",
        text: "[paperclip] Adapter execution timeout: timeoutSec=14400 (sandbox default; set adapterConfig.timeoutSec to override).",
      },
      {
        kind: "stderr",
        ts: "2026-03-12T00:00:02.000Z",
        text: "[paperclip] ACPX child stderr tail (turn): error: missing credentials",
      },
      {
        kind: "assistant",
        ts: "2026-03-12T00:00:03.000Z",
        text: "Working on the task.",
      },
    ];

    const blocks = normalizeTranscript(entries, false);

    // The start-of-run timeout notice is a diagnostic, not a failure, so nice
    // mode hides it. Other stderr still shows as a log block.
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      type: "stderr_group",
      lines: [{ text: "[paperclip] ACPX child stderr tail (turn): error: missing credentials" }],
    });
    expect(blocks[1]).toMatchObject({
      type: "message",
      role: "assistant",
      text: "Working on the task.",
    });
  });

  it("keeps the adapter execution timeout notice in raw mode for diagnosis", () => {
    const notice =
      "[paperclip] Adapter execution timeout: none (no adapter wall-clock timeout for this target; set adapterConfig.timeoutSec to add one).";

    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView mode="raw" entries={[{ kind: "stderr", ts: "2026-03-12T00:00:00.000Z", text: notice }]} />
      </ThemeProvider>,
    );

    expect(html).toContain(notice);
  });

  it("renders successful result summaries as markdown in nice mode", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView
          density="compact"
          entries={[
            {
              kind: "result",
              ts: "2026-03-12T00:00:02.000Z",
              text: "## Summary\n\n- fixed deploy config\n- posted issue update",
              inputTokens: 10,
              outputTokens: 20,
              cachedTokens: 0,
              costUsd: 0,
              subtype: "success",
              isError: false,
              errors: [],
            },
          ]}
        />
      </ThemeProvider>,
    );

    expect(html).toContain("<h2>Summary</h2>");
    expect(html).toMatch(/<li[^>]*>fixed deploy config<\/li>/);
    expect(html).toMatch(/<li[^>]*>posted issue update<\/li>/);
    expect(html).not.toContain("result");
  });

  it("links tool rows to pending governed action decisions", () => {
    const invocationId = "11111111-1111-4111-8111-111111111111";
    const actionRequestId = "22222222-2222-4222-8222-222222222222";
    const decision: ToolRunDecision = {
      invocation: {
        id: invocationId,
        companyId: "company-1",
        idempotencyKey: null,
        actorType: "agent",
        actorId: "agent-1",
        agentId: "agent-1",
        issueId: "issue-1",
        runId: "run-1",
        applicationId: null,
        connectionId: null,
        catalogEntryId: null,
        toolName: "send_email",
        argumentsHash: "hash-1",
        argumentsSummary: { summary: "{\"to\":\"redacted\"}" },
        policyDecision: "require_approval",
        matchedPolicyIds: [],
        approvalState: "pending",
        status: "awaiting_approval",
        upstreamRequestId: null,
        resultHash: null,
        resultSummary: null,
        resultSizeBytes: null,
        resultArtifactId: null,
        errorCode: null,
        errorMessage: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date("2026-03-12T00:00:00.000Z"),
        updatedAt: new Date("2026-03-12T00:00:00.000Z"),
      },
      actionRequest: {
        id: actionRequestId,
        companyId: "company-1",
        invocationId,
        issueId: "issue-1",
        interactionId: "33333333-3333-4333-8333-333333333333",
        approvalId: null,
        status: "pending",
        canonicalArgumentsHash: "hash-1",
        canonicalArgumentsSummary: { summary: "{\"to\":\"redacted\"}" },
        signedArguments: null,
        previewMarkdown: "Tool: `send_email`",
        requestedByAgentId: "agent-1",
        requestedByUserId: null,
        resolvedByAgentId: null,
        resolvedByUserId: null,
        decidedByAgentId: null,
        decidedByUserId: null,
        decidedAt: null,
        expiresAt: null,
        resolvedAt: null,
        createdAt: new Date("2026-03-12T00:00:00.000Z"),
        updatedAt: new Date("2026-03-12T00:00:00.000Z"),
      },
      auditEvents: [],
      latestAuditEvent: null,
      decision: "require_approval",
      outcome: "pending",
      reasonCode: "requires_approval_policy",
      denialReason: null,
      pendingAction: {
        actionRequestId,
        issueId: "issue-1",
        interactionId: "33333333-3333-4333-8333-333333333333",
        approvalId: null,
        status: "pending",
        previewMarkdown: "Tool: `send_email`",
      },
    };

    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView
          density="compact"
          entries={[
            {
              kind: "tool_call",
              ts: "2026-03-12T00:00:00.000Z",
              name: "send_email",
              invocationId,
              input: { to: "redacted@example.com" },
            },
          ]}
          toolDecisions={[decision]}
        />
      </ThemeProvider>,
    );

    expect(html).toContain("Needs approval");
    expect(html).toContain(`Action request ${actionRequestId.slice(0, 8)}`);
  });

  it("windows large raw transcripts instead of rendering every entry at once", () => {
    const entries: TranscriptEntry[] = Array.from({ length: 500 }, (_, index) => ({
      kind: "stdout",
      ts: `2026-03-12T00:${String(index % 60).padStart(2, "0")}:00.000Z`,
      text: `line-${index}`,
    }));

    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView mode="raw" entries={entries} />
      </ThemeProvider>,
    );

    expect(html).toContain("line-0");
    expect(html).toContain("line-179");
    expect(html).not.toContain("line-250");
    expect(html).not.toContain("line-499");
  });

  it("keeps the streaming tail block's key stable as deltas merge in", () => {
    // A streaming assistant message accumulates deltas; each delta advances the
    // block's `ts`. The React key must stay anchored to the block's opening
    // timestamp so the tail does not unmount/remount (restarting its fade).
    const firstDelta: TranscriptEntry[] = [
      { kind: "assistant", ts: "2026-03-12T00:00:00.000Z", text: "Hel", delta: true },
    ];
    const withMoreDeltas: TranscriptEntry[] = [
      ...firstDelta,
      { kind: "assistant", ts: "2026-03-12T00:00:00.400Z", text: "lo the", delta: true },
      { kind: "assistant", ts: "2026-03-12T00:00:00.900Z", text: "re", delta: true },
    ];

    const keyOf = (entries: TranscriptEntry[]) => {
      const keyed = keyTranscriptBlocks(normalizeTranscript(entries, true));
      return keyed[keyed.length - 1]!.key;
    };

    // Same opening timestamp → identical key even though `ts` advanced.
    expect(keyOf(withMoreDeltas)).toBe(keyOf(firstDelta));
    // And that key is anchored to the opening ts, not the latest one.
    expect(keyOf(withMoreDeltas)).toContain("2026-03-12T00:00:00.000Z");
    expect(keyOf(withMoreDeltas)).not.toContain("2026-03-12T00:00:00.900Z");
  });

  it("assigns unique keys and does not remount earlier blocks when a new tail arrives", () => {
    const base: TranscriptEntry[] = [
      { kind: "assistant", ts: "2026-03-12T00:00:00.000Z", text: "first message", delta: true },
      { kind: "thinking", ts: "2026-03-12T00:00:01.000Z", text: "pondering", delta: true },
    ];
    const withNewTail: TranscriptEntry[] = [
      ...base,
      { kind: "assistant", ts: "2026-03-12T00:00:02.000Z", text: "second message", delta: true },
    ];

    const baseKeys = keyTranscriptBlocks(normalizeTranscript(base, true)).map((b) => b.key);
    const nextKeys = keyTranscriptBlocks(normalizeTranscript(withNewTail, true)).map((b) => b.key);

    // Keys are unique within a render.
    expect(new Set(nextKeys).size).toBe(nextKeys.length);
    // Existing blocks keep their identity when a new block appends after them.
    expect(nextKeys.slice(0, baseKeys.length)).toEqual(baseKeys);
  });

  it("formats a finished tool call's duration and hides invalid or running times", () => {
    expect(formatToolDuration("2026-03-12T00:00:00.000Z", "2026-03-12T00:00:00.850Z")).toBe("850 ms");
    expect(formatToolDuration("2026-03-12T00:00:00.000Z", "2026-03-12T00:00:12.400Z")).toBe("12.4 s");
    expect(formatToolDuration("2026-03-12T00:00:00.000Z", "2026-03-12T00:02:05.000Z")).toBe("2 min 5 s");
    expect(formatToolDuration("2026-03-12T00:00:00.000Z", undefined)).toBeNull();
    expect(formatToolDuration(undefined, "2026-03-12T00:00:01.000Z")).toBeNull();
    expect(formatToolDuration("not-a-date", "2026-03-12T00:00:01.000Z")).toBeNull();
    expect(formatToolDuration("2026-03-12T00:00:02.000Z", "2026-03-12T00:00:01.000Z")).toBeNull();
  });

  it("shows a finished tool call's duration in the transcript", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView
          entries={[
            { kind: "tool_call", ts: "2026-03-12T00:00:00.000Z", name: "read", toolUseId: "tool-1", input: { file: "README.md" } },
            { kind: "tool_result", ts: "2026-03-12T00:00:00.850Z", toolUseId: "tool-1", toolName: "read", content: "ok", isError: false },
          ]}
        />
      </ThemeProvider>,
    );

    expect(html).toContain("850 ms");
  });

  it("shortens an input or result over the 4000 character limit and notes the full size", () => {
    const longText = `${"x".repeat(TRANSCRIPT_PAYLOAD_LIMIT)}TAIL_MARKER`;
    const html = renderToStaticMarkup(<TranscriptPayload text={longText} />);

    expect(html).toContain("Show all");
    expect(html).toContain(`Full size: ${(longText.length).toLocaleString("en-US")} characters`);
    expect(html).not.toContain("TAIL_MARKER");

    const atLimit = renderToStaticMarkup(<TranscriptPayload text={"y".repeat(TRANSCRIPT_PAYLOAD_LIMIT)} />);
    expect(atLimit).not.toContain("Show all");
  });

  it("expands a large tool group payload when Show all is clicked", () => {
    const longInput = `${"a".repeat(4100)}TOOL_TAIL_MARKER`;
    const { container, cleanup } = renderTranscript([
      { kind: "tool_call", ts: "2026-03-12T00:00:00.000Z", name: "read", toolUseId: "tool-1", input: longInput },
      { kind: "tool_result", ts: "2026-03-12T00:00:01.000Z", toolUseId: "tool-1", toolName: "read", content: "ok", isError: false },
    ]);
    try {
      clickControl(container, "Expand tool details");
      expect(container.textContent).toContain("Full size:");
      expect(container.textContent).not.toContain("TOOL_TAIL_MARKER");

      clickControl(container, "Show all");
      expect(container.textContent).toContain("TOOL_TAIL_MARKER");
      expect(findControl(container, "Show less")).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  it("shortens command group results through the shared payload view", () => {
    const longResult = `${"b".repeat(4100)}CMD_TAIL_MARKER`;
    const { container, cleanup } = renderTranscript([
      { kind: "tool_call", ts: "2026-03-12T00:00:00.000Z", name: "command_execution", toolUseId: "cmd-1", input: { command: "cat big.log" } },
      { kind: "tool_result", ts: "2026-03-12T00:00:00.500Z", toolUseId: "cmd-1", toolName: "command_execution", content: longResult, isError: false },
    ]);
    try {
      clickControl(container, "Expand command details");
      expect(container.textContent).toContain("Full size:");
      expect(container.textContent).not.toContain("CMD_TAIL_MARKER");

      clickControl(container, "Show all");
      expect(container.textContent).toContain("CMD_TAIL_MARKER");
    } finally {
      cleanup();
    }
  });

  it("shows no duration for a running call without a result", () => {
    const { container, cleanup } = renderTranscript([
      { kind: "tool_call", ts: "2026-03-12T00:00:00.000Z", name: "send_email", toolUseId: "tool-1", input: { to: "ops@example.com" } },
    ]);
    try {
      expect(container.textContent).toContain("Using Send Email");
      expect(container.textContent).not.toContain("Completed");
      clickControl(container, "Expand tool details");
      expect(container.textContent).toContain("Running");
      expect(container.textContent).toContain("Input");
      expect(container.textContent).not.toContain("Result");
      expect(container.textContent).not.toMatch(/\d+(?:\.\d+)? (?:ms|s|min|h)\b/);
    } finally {
      cleanup();
    }
  });

  it("marks a failed call as an error and shows its error text after expanding", () => {
    const { container, cleanup } = renderTranscript([
      { kind: "tool_call", ts: "2026-03-12T00:00:00.000Z", name: "read", toolUseId: "tool-1", input: { file: "secret.txt" } },
      { kind: "tool_result", ts: "2026-03-12T00:00:00.200Z", toolUseId: "tool-1", toolName: "read", content: "boom: permission denied", isError: true },
    ]);
    try {
      clickControl(container, "Expand tool details");
      expect(container.textContent).toContain("Errored");
      expect(container.textContent).toContain("boom: permission denied");
      const errorPre = Array.from(container.querySelectorAll("pre")).find((pre) => pre.textContent?.includes("boom: permission denied"));
      expect(errorPre?.className).toContain("text-red-700");
    } finally {
      cleanup();
    }
  });

  it("uses the latest end time for a tool group header when calls finish out of order", () => {
    const { container, cleanup } = renderTranscript([
      { kind: "tool_call", ts: "2026-03-12T00:00:00.000Z", name: "read", toolUseId: "a", input: { file: "a.ts" } },
      { kind: "tool_call", ts: "2026-03-12T00:00:01.000Z", name: "read", toolUseId: "b", input: { file: "b.ts" } },
      { kind: "tool_result", ts: "2026-03-12T00:00:12.400Z", toolUseId: "a", toolName: "read", content: "ok", isError: false },
      { kind: "tool_result", ts: "2026-03-12T00:00:02.000Z", toolUseId: "b", toolName: "read", content: "ok", isError: false },
    ]);
    try {
      const text = container.textContent ?? "";
      expect(text).toContain("Used Read (2 calls)");
      expect(text).toContain("12.4 s");
      expect(text).not.toContain("2.0 s");
    } finally {
      cleanup();
    }
  });

  it("uses the latest end time for a command group header when calls finish out of order", () => {
    const { container, cleanup } = renderTranscript([
      { kind: "tool_call", ts: "2026-03-12T00:00:00.000Z", name: "command_execution", toolUseId: "c1", input: { command: "sleep 9" } },
      { kind: "tool_call", ts: "2026-03-12T00:00:01.000Z", name: "command_execution", toolUseId: "c2", input: { command: "true" } },
      { kind: "tool_result", ts: "2026-03-12T00:00:12.400Z", toolUseId: "c1", toolName: "command_execution", content: "done", isError: false },
      { kind: "tool_result", ts: "2026-03-12T00:00:02.000Z", toolUseId: "c2", toolName: "command_execution", content: "done", isError: false },
    ]);
    try {
      const text = container.textContent ?? "";
      expect(text).toContain("12.4 s");
      expect(text).not.toContain("2.0 s");
    } finally {
      cleanup();
    }
  });

  it("shows no duration for a lone tool_result whose call is missing", () => {
    const entries: TranscriptEntry[] = [
      { kind: "tool_result", ts: "2026-03-12T00:00:05.000Z", toolUseId: "orphan-1", toolName: "read", content: "orphan output", isError: false },
    ];
    const toolBlocks = normalizeTranscript(entries, false);
    expect(toolBlocks).toHaveLength(1);
    const grouped = toolBlocks[0];
    expect(grouped?.type).toBe("tool_group");
    const orphan = grouped?.type === "tool_group" ? grouped.items[0] : undefined;
    expect(orphan?.ts).toBe("2026-03-12T00:00:05.000Z");
    expect(orphan?.endTs).toBeUndefined();
    expect(grouped?.type === "tool_group" ? grouped.endTs : "unexpected").toBeUndefined();

    const { container, cleanup } = renderTranscript(entries);
    try {
      expect(container.textContent).toContain("Used Read");
      expect(container.textContent).not.toMatch(/\d+(?:\.\d+)? (?:ms|s|min|h)\b/);
      clickControl(container, "Expand tool details");
      expect(container.textContent).toContain("Completed");
      expect(container.textContent).toContain("orphan output");
      expect(container.textContent).not.toMatch(/\d+(?:\.\d+)? (?:ms|s|min|h)\b/);
      expect(container.textContent).not.toContain("0 ms");
    } finally {
      cleanup();
    }
  });

  it("still shows 0 ms for a matched call whose start and end times are equal", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView
          entries={[
            { kind: "tool_call", ts: "2026-03-12T00:00:00.000Z", name: "read", toolUseId: "tool-1", input: { file: "README.md" } },
            { kind: "tool_result", ts: "2026-03-12T00:00:00.000Z", toolUseId: "tool-1", toolName: "read", content: "ok", isError: false },
          ]}
        />
      </ThemeProvider>,
    );

    expect(html).toContain("0 ms");
  });
});
