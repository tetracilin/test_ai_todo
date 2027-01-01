import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  runAdapterExecutionTargetProcess,
  ensureAdapterExecutionTargetCommandResolvable,
  resolveAdapterExecutionTargetCommandForLogs,
  ensureCommandResolvable,
  resolveCommandForLogs,
  processResult,
} = vi.hoisted(() => {
  const processResult: { stdout: string; stderr: string; exitCode: number } = {
    stdout: "",
    stderr: "",
    exitCode: 0,
  };
  return {
    processResult,
    runAdapterExecutionTargetProcess: vi.fn(async () => ({
      exitCode: processResult.exitCode,
      signal: null,
      timedOut: false,
      stdout: processResult.stdout,
      stderr: processResult.stderr,
      pid: 321,
      startedAt: new Date().toISOString(),
    })),
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "/usr/bin/claude"),
    ensureCommandResolvable: vi.fn(async () => undefined),
    resolveCommandForLogs: vi.fn(async () => "/usr/bin/claude"),
  };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureCommandResolvable,
    resolveCommandForLogs,
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable,
    resolveAdapterExecutionTargetCommandForLogs,
    runAdapterExecutionTargetProcess,
  };
});

import { runClaudeLogin } from "./execute.js";

describe("runClaudeLogin", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    processResult.stdout = "";
    processResult.stderr = "";
    processResult.exitCode = 0;
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("runs the Claude command with the auth login arguments", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-login-"));
    cleanupDirs.push(cwd);

    await runClaudeLogin({
      runId: "run-login-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      config: { command: "claude", cwd, timeoutSec: 30, graceSec: 10 },
      context: {},
    });

    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(1);
    const [runId, target, command, args, options] = runAdapterExecutionTargetProcess.mock.calls[0] as unknown as [
      string,
      unknown,
      string,
      string[],
      { cwd: string; env: Record<string, string>; timeoutSec: number; graceSec: number },
    ];
    expect(runId).toBe("run-login-1");
    expect(target).toBeNull();
    expect(command).toBe("claude");
    expect(args).toEqual(["auth", "login"]);
    expect(options.cwd).toBe(cwd);
    expect(options.env.PAPERCLIP_RUN_ID).toBe("run-login-1");
    expect(options.timeoutSec).toBe(30);
    expect(options.graceSec).toBe(10);
  });

  it("returns the login URL printed on stdout in the result", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-login-"));
    cleanupDirs.push(cwd);
    processResult.stdout = "If the browser does not open, visit https://claude.ai/login to sign in.\n";

    const result = await runClaudeLogin({
      runId: "run-login-2",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      config: { command: "claude", cwd },
      context: {},
    });

    expect(result.loginUrl).toBe("https://claude.ai/login");
    expect(result.stdout).toContain("https://claude.ai/login");
  });
});
