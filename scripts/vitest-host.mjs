// Host setup shared by the vitest configs whose tests start PostgreSQL.
//
// 1. PostgreSQL refuses to run as root, and the factory workers run as root. The same
//    vitest command is then run again inside a user namespace: the process no longer looks
//    like root to PostgreSQL, while files it writes still belong to root on the host.
//    Nothing is installed and no system user is created.
// 2. One temporary folder per vitest run holds the migrated database template that every
//    test file copies (packages/db/src/test-embedded-postgres.ts).

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const NAMESPACE_MARKER = "PAPERCLIP_TEST_USER_NAMESPACE";
export const TEMPLATE_DIR_ENV = "PAPERCLIP_TEST_PG_TEMPLATE_DIR";

const NAMESPACE_COMMAND = ["--user", "--map-user=1000", "--map-group=1000", "--"];

// Only the vitest command line may be restarted. Another tool that merely reads a vitest
// config (an editor, a linter) must not be.
export function needsUserNamespace({ platform, uid, env, entry }) {
  return (
    platform === "linux" &&
    uid === 0 &&
    !env[NAMESPACE_MARKER] &&
    /(^|[\\/])vitest(\.mjs)?$/.test(entry ?? "")
  );
}

function runInUserNamespace() {
  // Without unshare the run goes on as root; the database helper then fails with the reason.
  if (spawnSync("unshare", [...NAMESPACE_COMMAND, "true"]).status !== 0) return;
  const result = spawnSync(
    "unshare",
    [
      ...NAMESPACE_COMMAND,
      // End the tests when this process is killed, for example by a worker's time limit.
      "setpriv",
      "--pdeathsig",
      "TERM",
      process.execPath,
      ...process.execArgv,
      ...process.argv.slice(1),
    ],
    { stdio: "inherit", env: { ...process.env, [NAMESPACE_MARKER]: "1" } },
  );
  process.exit(result.status ?? 1);
}

export function prepareVitestHost() {
  if (
    needsUserNamespace({
      platform: process.platform,
      uid: process.getuid?.(),
      env: process.env,
      entry: process.argv[1],
    })
  ) {
    runInUserNamespace();
  }
  if (!process.env[TEMPLATE_DIR_ENV]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "paperclip-pg-template-"));
    process.env[TEMPLATE_DIR_ENV] = dir;
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
}
