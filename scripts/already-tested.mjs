#!/usr/bin/env node
// Decides which test groups a push to beta may skip, because the same files already passed
// them in the merged pull request. Used by the `changes` job of .github/workflows/t3-ci.yml.
//
// A green required check is not enough: `server-tests` is green without running a single
// test when the pull request changed no server path, `unit` is green without the unit jobs
// when it changed only documentation, and `build` is skipped for docs. So a group
// counts only when its own jobs ran and succeeded. Any doubt means "not tested".
//
// stdin: {"tree": "<sha>", "headTree": "<sha>", "checkRuns": [{"name", "conclusion", "appId"}]}
// stdout: unit_tested=, build_tested= and server_tested= lines for $GITHUB_OUTPUT.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const GITHUB_ACTIONS_APP_ID = 15368;
const SHARD_PREFIX = "server-tests-shard (";

export function alreadyTested({ tree, headTree, checkRuns } = {}) {
  const nothing = { unit: false, build: false, server: false };
  if (!tree || tree !== headTree || !Array.isArray(checkRuns)) return nothing;
  const runs = checkRuns.filter((run) => run.appId === GITHUB_ACTIONS_APP_ID);
  const passed = (match) => {
    const found = runs.filter((run) => match(run.name));
    return found.length > 0 && found.every((run) => run.conclusion === "success");
  };
  return {
    unit: ["unit", "unit-core", "unit-ui"].every((job) => passed((name) => name === job)),
    build: passed((name) => name === "build"),
    server: passed((name) => name === "server-tests") && passed((name) => name.startsWith(SHARD_PREFIX)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    console.error("unreadable input; every test group runs");
  }
  const tested = alreadyTested(input ?? {});
  for (const group of ["unit", "build", "server"]) console.log(`${group}_tested=${tested[group]}`);
}
