import { defineConfig } from "vitest/config";
import { prepareVitestHost } from "../../scripts/vitest-host.mjs";

prepareVitestHost();

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
