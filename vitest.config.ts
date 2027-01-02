import { defineConfig } from "vitest/config";
import { prepareVitestHost } from "./scripts/vitest-host.mjs";

prepareVitestHost();

export default defineConfig({
  test: {
    projects: [
      "packages/shared",
      "packages/skills-catalog",
      "packages/tailscale-https-broker",
      "packages/teams-catalog",
      "packages/db",
      "packages/adapter-utils",
      "packages/adapters/claude-local",
      "packages/adapters/codex-local",
      "packages/adapters/cursor-cloud",
      "packages/adapters/cursor-local",

      "packages/adapters/grok-local",
      "packages/adapters/hermes",
      "packages/adapters/kimi-local",
      "packages/adapters/openclaw-gateway",
      "packages/adapters/opencode-local",
      "packages/adapters/pi-local",
      "packages/mcp-server",
      "packages/plugins/plugin-llm-wiki",
      "packages/plugins/plugin-workspace-diff",
      "packages/plugins/sdk",
      "packages/plugins/create-paperclip-plugin",
      "server",
      "ui",
      "cli",
    ],
  },
});
