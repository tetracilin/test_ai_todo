import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import {
  defaultSuiteWeight,
  loadShardDurations,
  partitionGeneralServerSuites,
} from "../general-server-shard.mjs";
import {
  createRunTracker,
  formatSummary,
  normalizeExitStatus,
} from "../vitest-run-summary.mjs";
import { NAMESPACE_MARKER, needsUserNamespace } from "../vitest-host.mjs";
import { applySuiteFilter, validateSuiteFilter } from "../vitest-suite-filter.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = path.join(repoRoot, "scripts", "run-vitest-stable.mjs");
const durationsManifest = path.join(repoRoot, "scripts", "general-server-shard-durations.json");
const serializedDurationsManifest = path.join(
  repoRoot,
  "scripts",
  "serialized-shard-durations.json",
);

function dryRun(args) {
  const result = spawnSync(process.execPath, [script, ...args, "--dry-run"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return result;
}

function dryRunJson(args) {
  const result = dryRun(args);
  assert.equal(result.status, 0, `expected success for ${args.join(" ")}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

const SHARD_COUNT = 5;
const SERIALIZED_SHARD_COUNT = 5;


test("the serialized shards form a complete, non-overlapping partition", () => {
  const shards = Array.from({ length: SERIALIZED_SHARD_COUNT }, (_, index) =>
    dryRunJson(["--mode", "serialized", "--shard-index", String(index), "--shard-count", String(SERIALIZED_SHARD_COUNT)]),
  );

  const total = shards[0].serializedSuiteCount;
  const selected = shards.flatMap((shard) => shard.selectedSerializedSuites);
  assert.equal(selected.length, total, "every serialized suite must be selected exactly once");
  assert.equal(new Set(selected).size, total, "serialized shards must not overlap");
});

test("the general-server shards form a complete, non-overlapping partition", () => {
  const shards = Array.from({ length: SHARD_COUNT }, (_, index) =>
    dryRunJson(["--mode", "general", "--group", "general-server", "--shard-index", String(index), "--shard-count", String(SHARD_COUNT)]),
  );

  const total = shards[0].generalServerSuiteCount;
  assert.ok(total > 0, "expected a non-empty general-server suite set");

  const seen = new Set();
  let selectedTotal = 0;
  for (const shard of shards) {
    assert.equal(shard.generalServerSuiteCount, total, "suite count must be stable across shards");
    for (const file of shard.selectedGeneralServerSuites) {
      assert.ok(!seen.has(file), `suite assigned to more than one shard: ${file}`);
      seen.add(file);
      selectedTotal += 1;
    }
  }

  // Every suite runs exactly once: union covers the whole set with no overlap.
  assert.equal(selectedTotal, total, "every suite must be selected exactly once");
  assert.equal(seen.size, total, "union of shards must cover the whole suite set");
});

test("a route/authz suite never leaks into the general-server shards", () => {
  const shard = dryRunJson(["--mode", "general", "--group", "general-server", "--shard-index", "0", "--shard-count", SHARD_COUNT.toString()]);
  for (const file of shard.selectedGeneralServerSuites) {
    assert.ok(
      !/[^/]*(?:route|routes|authz)[^/]*\.test\.ts$/.test(file),
      `route/authz suite must stay in the serialized lane, not general-server: ${file}`,
    );
  }
});

test("shard flags are rejected for the workspaces-b group", () => {
  const result = dryRun(["--mode", "general", "--group", "general-workspaces-b", "--shard-index", "0", "--shard-count", "3"]);
  assert.notEqual(result.status, 0, "workspaces-b must not accept shard flags");
});

test("workspaces-a shards map to Vitest native --shard slices over a stable project list", () => {
  const shards = [0, 1].map((index) =>
    dryRunJson([
      "--mode", "general", "--group", "general-workspaces-a",
      "--shard-index", String(index), "--shard-count", "2",
    ]),
  );

  assert.deepEqual(
    shards.map((shard) => shard.workspacesVitestShard),
    ["1/2", "2/2"],
    "each matrix job must pass its own --shard slice to vitest",
  );
  // Vitest's --shard partitions each project's file list deterministically, so
  // an identical project list across jobs is what guarantees complete,
  // non-overlapping coverage of the lane.
  assert.deepEqual(shards[0].workspaceProjects, shards[1].workspaceProjects);
  assert.ok(shards[0].workspaceProjects.length > 0, "workspaces-a must run at least one project");

  const unsharded = dryRunJson(["--mode", "general", "--group", "general-workspaces-a"]);
  assert.deepEqual(
    unsharded.workspaceProjects,
    shards[0].workspaceProjects,
    "sharding must not change which projects the lane covers",
  );
  assert.equal(unsharded.workspacesVitestShard, null);
});

test("duration-aware partition balances skewed weights better than round-robin", () => {
  // Round-robin puts all three heavy suites on shard 0 (indexes 0, 3, 6).
  const files = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
  const durations = { a: 30000, d: 30000, g: 30000, b: 100, c: 100, e: 100, f: 100, h: 100, i: 100 };

  const shards = partitionGeneralServerSuites(files, 3, durations);
  const totals = shards.map((shard) => shard.totalWeight);
  const maxTotal = Math.max(...totals);
  const minTotal = Math.min(...totals);
  assert.ok(
    maxTotal - minTotal <= 200,
    `expected near-even shard weights, got ${totals.join(", ")}`,
  );
  assert.equal(
    shards.flatMap((shard) => shard.files).sort().join(","),
    files.join(","),
    "partition must cover every file exactly once",
  );
});

test("the partition is deterministic for identical inputs", () => {
  const files = Array.from({ length: 50 }, (_, index) => `suite-${index}.test.ts`);
  const durations = Object.fromEntries(files.map((file, index) => [file, (index * 37) % 5000]));

  const first = partitionGeneralServerSuites(files, 3, durations);
  const second = partitionGeneralServerSuites(files, 3, durations);
  assert.deepEqual(first, second, "same inputs must always produce the same partition");
});

test("suites missing from the manifest get the median weight", () => {
  assert.equal(defaultSuiteWeight({ a: 100, b: 300, c: 900 }), 300);
  assert.equal(defaultSuiteWeight({ a: 100, b: 300, c: 500, d: 900 }), 400);
  assert.equal(defaultSuiteWeight({}), 1000, "empty manifest falls back to a fixed weight");
});

test("a missing or malformed manifest degrades to uniform weights", () => {
  assert.deepEqual(loadShardDurations(path.join(repoRoot, "scripts", "no-such-manifest.json")), {});

  const files = ["a", "b", "c", "d"];
  const shards = partitionGeneralServerSuites(files, 2, {});
  assert.equal(shards[0].files.length + shards[1].files.length, files.length);
  assert.equal(Math.abs(shards[0].files.length - shards[1].files.length), 0);
});

test("the checked-in manifest loads and covers most of the current suite set", () => {
  const durations = loadShardDurations(durationsManifest);
  assert.ok(Object.keys(durations).length > 0, "manifest must parse to a non-empty duration map");

  const shard = dryRunJson(["--mode", "general", "--group", "general-server", "--shard-index", "0", "--shard-count", "1"]);
  const currentFiles = shard.selectedGeneralServerSuites;
  const known = currentFiles.filter((file) => durations[file] !== undefined).length;
  assert.ok(
    known / currentFiles.length >= 0.5,
    `manifest is stale: only ${known} of ${currentFiles.length} suites have recorded durations — regenerate it from a recent PR run (see the manifest's $comment)`,
  );
});

test("the checked-in serialized manifest loads and covers most of the current suite set", () => {
  const durations = loadShardDurations(serializedDurationsManifest);
  assert.ok(Object.keys(durations).length > 0, "manifest must parse to a non-empty duration map");

  const shard = dryRunJson(["--mode", "serialized", "--shard-index", "0", "--shard-count", "1"]);
  const currentFiles = shard.selectedSerializedSuites;
  const known = currentFiles.filter((file) => durations[file] !== undefined).length;
  assert.ok(
    known / currentFiles.length >= 0.5,
    `manifest is stale: only ${known} of ${currentFiles.length} suites have recorded durations — regenerate it from a recent PR run (see the manifest's $comment)`,
  );
});

test("the real serialized shard partition is duration-balanced", () => {
  const durations = loadShardDurations(serializedDurationsManifest);
  const fallback = defaultSuiteWeight(durations);
  const shards = Array.from({ length: SERIALIZED_SHARD_COUNT }, (_, index) =>
    dryRunJson(["--mode", "serialized", "--shard-index", String(index), "--shard-count", String(SERIALIZED_SHARD_COUNT)]),
  );

  const totals = shards.map((shard) =>
    shard.selectedSerializedSuites.reduce((sum, file) => sum + (durations[file] ?? fallback), 0),
  );
  const maxTotal = Math.max(...totals);
  const minTotal = Math.min(...totals);
  // LPT keeps the spread within the heaviest single suite; use that as the bound.
  const heaviest = Math.max(...Object.values(durations));
  assert.ok(
    maxTotal - minTotal <= heaviest,
    `serialized shard weight spread ${maxTotal - minTotal}ms exceeds heaviest suite ${heaviest}ms: ${totals.join(", ")}`,
  );
});

test("the real shard partition is duration-balanced", () => {
  const durations = loadShardDurations(durationsManifest);
  const fallback = defaultSuiteWeight(durations);
  const shards = Array.from({ length: SHARD_COUNT }, (_, index) =>
    dryRunJson(["--mode", "general", "--group", "general-server", "--shard-index", String(index), "--shard-count", String(SHARD_COUNT)]),
  );

  const totals = shards.map((shard) =>
    shard.selectedGeneralServerSuites.reduce((sum, file) => sum + (durations[file] ?? fallback), 0),
  );
  const maxTotal = Math.max(...totals);
  const minTotal = Math.min(...totals);
  // LPT keeps the spread within the heaviest single suite; use that as the bound.
  const heaviest = Math.max(...Object.values(durations));
  assert.ok(
    maxTotal - minTotal <= heaviest,
    `shard weight spread ${maxTotal - minTotal}ms exceeds heaviest suite ${heaviest}ms: ${totals.join(", ")}`,
  );
});

test("the tracker keeps every result and reports only the failures", () => {
  const tracker = createRunTracker();
  tracker.record("a", 0, 1000);
  tracker.record("b", 1, 2500);
  tracker.record("c", 0, 10);
  tracker.record("d", 130, 4000);
  assert.equal(tracker.results.length, 4);
  assert.deepEqual(
    tracker.failures().map((result) => result.label),
    ["b", "d"],
  );
});

test("the summary lists every failed invocation with its exit code", () => {
  const text = formatSummary([
    { label: "ok-one", status: 0, durationMs: 1000 },
    { label: "server/src/__tests__/x-routes.test.ts", status: 1, durationMs: 6500 },
  ]);
  assert.match(text, /1 passed, 1 failed, 2 invocations/);
  assert.match(text, /FAIL \(exit 1\) server\/src\/__tests__\/x-routes\.test\.ts \[6\.5s\]/);
  assert.doesNotMatch(text, /ok-one/);
});

test("the summary of an all-green run has no failure section", () => {
  const text = formatSummary([{ label: "a", status: 0, durationMs: 5 }]);
  assert.match(text, /1 passed, 0 failed/);
  assert.doesNotMatch(text, /failed invocations/);
});

test("a signal-killed child (null status) counts as a failure", () => {
  assert.equal(normalizeExitStatus(null), 1);
  assert.equal(normalizeExitStatus(undefined), 1);
  assert.equal(normalizeExitStatus(0), 0);
  assert.equal(normalizeExitStatus(2), 2);
});

test("the runner's non-server project list is exactly vitest.config.ts minus server", () => {
  const result = spawnSync(process.execPath, [script, "--mode", "general", "--dry-run"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const { nonServerProjects } = JSON.parse(result.stdout);

  const configText = readFileSync(path.join(repoRoot, "vitest.config.ts"), "utf8");
  const block = /projects\s*:\s*\[([^\]]*)\]/.exec(configText);
  assert.ok(block, "vitest.config.ts must declare a projects list");
  const names = [...block[1].matchAll(/"([^"]+)"/g)].map(
    (match) => JSON.parse(readFileSync(path.join(repoRoot, match[1], "package.json"), "utf8")).name,
  );
  const configured = names.filter((name) => name !== "@paperclipai/server");
  assert.deepEqual(nonServerProjects, configured);
  assert.ok(configured.length > 0);
});

// Every test file must be run by something. Ninety files were not: two of those suites had
// been failing for months, and the others looked like protection that did not exist.
// A prefix below is a decision, not a to-do list. Add one only with the reason.
const NOT_RUN_ON_PURPOSE = {
  "packages/plugins/sandbox-providers/": "no sandbox provider is part of the deployed image",
  "packages/plugins/paperclip-plugin-fake-sandbox/": "helper for the sandbox providers",
  "packages/db/scripts/": "manual repair script",
  "tests/perf/": "measuring tool without a limit",
  "tests/release-smoke/": "needs a Docker instance, started by hand",
  "tests/storybook-visual/": "no runner since the fork, see technical-spec/fork/ORIGIN.md",
  "scripts/__tests__/storybook-visual-baseline.test.mjs": "same as tests/storybook-visual",
  "scripts/__tests__/serve-storybook-static.test.mjs": "same as tests/storybook-visual",
  "tests/e2e/multi-user": "own Playwright configs, started by hand",
  "tests/e2e/hermes-gateway-fixture.test.mjs": "checks a fixture that the e2e run starts anyway",
  "tests/e2e/smoke-lab-routine-classifier.test.mts": "started by hand",
  "scripts/smoke/": "started by hand against a live Hermes",
  "scripts/__tests__/provision-worktree-self-heal.test.mjs": "waits for a step in t3-ci.yml",
  "scripts/__tests__/run-typecheck-build-gaps.test.mjs": "waits for a step in t3-ci.yml",
  ".agents/skills/": "tools for contributors, not part of the product",
};

test("every test file in the repository is run by CI or is listed with a reason", () => {
  const files = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: repoRoot, encoding: "utf8" })
    .stdout.split("\n")
    .filter((file) => /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$/.test(file));
  assert.ok(files.length > 1000, `expected the whole suite, got ${files.length}`);

  // Ask vitest itself. A file in a project folder can still miss the pattern of the project.
  const vitest = path.join(repoRoot, "node_modules", "vitest", "vitest.mjs");
  const list = spawnSync(process.execPath, [vitest, "list", "--filesOnly", "--json", "--exclude", "**/dist/**"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(list.status, 0, list.stderr);
  const collected = new Set(
    JSON.parse(list.stdout).map(({ file }) => path.relative(repoRoot, file).split(path.sep).join("/")),
  );
  assert.ok(collected.size > 1000, `expected the whole suite, got ${collected.size}`);

  // A workflow names a script test directly or through a package.json script.
  const workflows = ["t3-ci.yml", "t3-nightly.yml"]
    .map((name) => readFileSync(path.join(repoRoot, ".github", "workflows", name), "utf8"))
    .join("\n");
  const { scripts } = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const commands = [
    workflows,
    ...Object.entries(scripts).filter(([name]) => workflows.includes(`pnpm ${name}`)).map(([, command]) => command),
  ].join("\n");

  const exceptions = Object.keys(NOT_RUN_ON_PURPOSE);
  const orphans = files.filter(
    (file) =>
      !exceptions.some((prefix) => file.startsWith(prefix)) &&
      !collected.has(file) &&
      !(file.startsWith("discord-bridge/") && workflows.includes("working-directory: discord-bridge")) &&
      !/^tests\/e2e\/[^/]+\.spec\.ts$/.test(file) &&
      !commands.includes(file),
  );
  assert.deepEqual(orphans, [], "no CI job runs these test files: add them to a vitest project or a workflow step, or delete them");

  const unused = exceptions.filter((prefix) => !files.some((file) => file.startsWith(prefix)));
  assert.deepEqual(unused, [], "remove exceptions that match no file");
});

// End-to-end: PAPERCLIP_VITEST_RUNNER_FAKE points the runner at a node script
// standing in for `pnpm exec vitest`, so the real runner loop is exercised
// without running any real tests. Works the same on Windows and Linux.
function runWithFakePnpm(args, failPattern) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fake-pnpm-"));
  const log = path.join(dir, "calls.log");
  const impl = path.join(dir, "fake-pnpm.mjs");
  writeFileSync(
    impl,
    `import { appendFileSync } from "node:fs";
     const a = process.argv.slice(2).join(" ");
     appendFileSync(${JSON.stringify(log)}, a + "\\n");
     process.exit(new RegExp(${JSON.stringify(failPattern)}).test(a) ? 1 : 0);`,
  );
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, PAPERCLIP_VITEST_RUNNER_FAKE: impl },
  });
  let calls = [];
  try {
    calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  } catch {
    // no invocation reached the fake; assertions below report stdout/stderr
  }
  const output = `\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
  return { result, calls, output };
}

test("a failing invocation does not stop the remaining ones, and the run exits 1", () => {
  const { result, calls, output } = runWithFakePnpm(
    ["--mode", "general", "--group", "general-workspaces-b"],
    "adapter-utils",
  );
  assert.ok(calls.length > 3, `expected several invocations, got ${calls.length}${output}`);
  assert.ok(calls.some((call) => call.includes("--project @paperclipai/db")), output);
  assert.ok(
    calls.some((call) => call.includes("--project @paperclipai/plugin-sdk")),
    `invocations after the failure must still run${output}`,
  );
  assert.equal(result.status, 1, output);
  assert.match(result.stdout, /1 failed/);
  assert.match(result.stdout, /FAIL \(exit 1\) .*adapter-utils/);
});

test("--bail stops at the first failing invocation", () => {
  const { result, calls, output } = runWithFakePnpm(
    ["--mode", "general", "--group", "general-workspaces-b", "--bail"],
    "adapter-utils",
  );
  assert.equal(result.status, 1, output);
  assert.ok(calls.at(-1)?.includes("adapter-utils"), `the failing invocation must be the last one run${output}`);
  assert.match(result.stdout, /1 failed/);
});

test("an all-green run exits 0 and prints the summary", () => {
  const { result, output } = runWithFakePnpm(
    ["--mode", "general", "--group", "general-workspaces-b"],
    "^$never-matches",
  );
  assert.equal(result.status, 0, output);
  assert.match(result.stdout, /0 failed/);
});

// ---- --only-suite / --skip-suite: run one serialized suite on its own job, and
// keep it out of the main slow-tests run, without losing the exclusion that stops
// the general-server lane from picking it up. ----

const WORKSPACE_RUNTIME = "server/src/__tests__/workspace-runtime.test.ts";
const SUITES = ["a.test.ts", "b.test.ts", "c.test.ts"];

test("applySuiteFilter keeps only, drops skip, and passes everything through by default", () => {
  assert.deepEqual(applySuiteFilter(SUITES, {}), SUITES);
  assert.deepEqual(applySuiteFilter(SUITES, { only: ["b.test.ts"] }), ["b.test.ts"]);
  assert.deepEqual(applySuiteFilter(SUITES, { skip: ["b.test.ts"] }), ["a.test.ts", "c.test.ts"]);
  assert.deepEqual(applySuiteFilter(SUITES, { only: [], skip: [] }), SUITES);
});

test("applySuiteFilter refuses to combine only and skip", () => {
  assert.throws(() => applySuiteFilter(SUITES, { only: ["a.test.ts"], skip: ["b.test.ts"] }), /cannot combine/);
});

test("validateSuiteFilter names every suite that does not exist", () => {
  assert.deepEqual(validateSuiteFilter(SUITES, { only: ["a.test.ts"] }), []);
  const errors = validateSuiteFilter(SUITES, { skip: ["a.test.ts", "typo.test.ts"], only: [] });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /typo.test.ts/);
});

function suiteDryRun(args) {
  const result = spawnSync(process.execPath, [script, ...args, "--dry-run"], { cwd: repoRoot, encoding: "utf8" });
  return { result, json: result.status === 0 ? JSON.parse(result.stdout) : null };
}

test("--only-suite selects exactly that serialized suite", () => {
  const { result, json } = suiteDryRun(["--mode", "serialized", "--only-suite", WORKSPACE_RUNTIME]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(json.selectedSerializedSuites, [WORKSPACE_RUNTIME]);
  assert.deepEqual(json.onlySuites, [WORKSPACE_RUNTIME]);
});

test("--skip-suite removes that suite from the serialized run and nothing else", () => {
  const all = suiteDryRun(["--mode", "serialized"]).json.selectedSerializedSuites;
  const { result, json } = suiteDryRun(["--mode", "serialized", "--skip-suite", WORKSPACE_RUNTIME]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(all.includes(WORKSPACE_RUNTIME));
  assert.equal(json.selectedSerializedSuites.length, all.length - 1);
  assert.ok(!json.selectedSerializedSuites.includes(WORKSPACE_RUNTIME));
});

test("an unknown suite, only with skip, and --only-suite outside serialized mode all fail", () => {
  const unknown = suiteDryRun(["--mode", "serialized", "--only-suite", "server/src/__tests__/no-such.test.ts"]);
  assert.equal(unknown.result.status, 1);
  assert.match(unknown.result.stderr, /no-such.test.ts/);

  const both = suiteDryRun(["--mode", "serialized", "--only-suite", WORKSPACE_RUNTIME, "--skip-suite", WORKSPACE_RUNTIME]);
  assert.equal(both.result.status, 1);
  assert.match(both.result.stderr, /cannot combine/);

  const wrongMode = suiteDryRun(["--mode", "all", "--only-suite", WORKSPACE_RUNTIME]);
  assert.equal(wrongMode.result.status, 1);
  assert.match(wrongMode.result.stderr, /--only-suite/);
});

test("--only-suite runs exactly one vitest invocation, for that file", () => {
  const { result, calls, output } = runWithFakePnpm(["--mode", "serialized", "--only-suite", WORKSPACE_RUNTIME], "^$never-matches");
  assert.equal(result.status, 0, output);
  assert.equal(calls.length, 1, output);
  assert.ok(calls[0].includes(WORKSPACE_RUNTIME), calls[0]);
});

test("--skip-suite in a full run drops the serialized invocation but the general-server lane still excludes the file", () => {
  const { result, calls, output } = runWithFakePnpm(["--mode", "all", "--skip-suite", WORKSPACE_RUNTIME], "^$never-matches");
  assert.equal(result.status, 0, output);
  assert.ok(
    !calls.some((call) => call.includes(WORKSPACE_RUNTIME + " --pool=forks")),
    "workspace-runtime must not run as a serialized suite",
  );
  const generalServer = calls.find((call) => call.includes("--exclude") && call.includes("@paperclipai/server"));
  assert.ok(generalServer, "expected the general-server invocation");
  assert.ok(
    generalServer.includes("--exclude src/__tests__/workspace-runtime.test.ts"),
    "the general-server lane must keep excluding the skipped suite, or it would run there instead",
  );
});

test("a serialized shard is one vitest invocation that names every suite, one file at a time", () => {
  const args = ["--mode", "serialized", "--shard-index", "0", "--shard-count", "5"];
  const expected = suiteDryRun(args).json.selectedSerializedSuites;
  const { result, calls, output } = runWithFakePnpm(args, "^$never-matches");
  assert.equal(result.status, 0, output);
  assert.equal(calls.length, 1, output);
  const words = calls[0].split(" ");
  assert.deepEqual(words.filter((word) => word.endsWith(".test.ts")), expected);
  for (const flag of ["--no-file-parallelism", "--maxWorkers=1", "--pool=forks", "--isolate"]) {
    assert.ok(words.includes(flag), `${flag} keeps the suites apart: ${calls[0]}`);
  }
});

test("a failing serialized shard fails the run", () => {
  const { result, output } = runWithFakePnpm(
    ["--mode", "serialized", "--shard-index", "0", "--shard-count", "5"],
    "serialized|routes",
  );
  assert.equal(result.status, 1, output);
  assert.match(result.stdout, /FAIL \(exit 1\) serialized shard 1\/5/);
});

test("the runner removes its temporary folders", () => {
  // The same parent folder as in run-vitest-stable.mjs.
  const parent = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const before = new Set(readdirSync(parent).filter((name) => name.startsWith("pcvt-")));
  const { result, output } = runWithFakePnpm(["--mode", "general", "--group", "general-workspaces-b"], "^$never-matches");
  assert.equal(result.status, 0, output);
  const pid = /pcvt-(\d+)-/;
  const left = readdirSync(parent).filter((name) => name.startsWith("pcvt-") && !before.has(name));
  // Another run on the same host may be active; only this runner's folders count.
  assert.deepEqual(left.filter((name) => pid.exec(name)?.[1] === String(result.pid)), []);
});

test("only a vitest command line that runs as root on Linux is moved into a user namespace", () => {
  const root = { platform: "linux", uid: 0, env: {}, entry: "/repo/node_modules/vitest/vitest.mjs" };
  assert.equal(needsUserNamespace(root), true);
  assert.equal(needsUserNamespace({ ...root, uid: 1001 }), false);
  assert.equal(needsUserNamespace({ ...root, platform: "darwin" }), false);
  assert.equal(needsUserNamespace({ ...root, entry: "/repo/node_modules/eslint/bin/eslint.js" }), false);
  assert.equal(needsUserNamespace({ ...root, env: { [NAMESPACE_MARKER]: "1" } }), false, "no endless restart");
});

// Runs prepareVitestHost() in a child whose entry file is called vitest.mjs, as in a real
// run. The child claims to be root, so the test also works for a normal user.
function writeHostEntry(dir, body) {
  const entry = path.join(dir, "vitest.mjs");
  const host = pathToFileURL(path.join(repoRoot, "scripts", "vitest-host.mjs")).href;
  writeFileSync(
    entry,
    `import { prepareVitestHost } from ${JSON.stringify(host)};\n` +
      `if (!process.env.${NAMESPACE_MARKER}) process.getuid = () => 0;\n` +
      `prepareVitestHost();\n${body}\n`,
  );
  return entry;
}

function hostEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env[NAMESPACE_MARKER];
  return env;
}

const onLinux = { skip: process.platform === "linux" ? false : "Linux only" };

test("a root run restarts the same command in the namespace and passes on its exit code", onLinux, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vitest-host-"));
  const log = path.join(dir, "calls.log");
  // Each stand-in logs its arguments, drops its own options and runs the rest.
  writeFileSync(path.join(dir, "unshare"), `#!/bin/sh\necho "unshare $*" >> "${log}"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  writeFileSync(path.join(dir, "setpriv"), `#!/bin/sh\necho "setpriv $1 $2" >> "${log}"\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  const entry = writeHostEntry(
    dir,
    `console.log(JSON.stringify({ marker: process.env.${NAMESPACE_MARKER}, args: process.argv.slice(2) })); process.exit(3);`,
  );
  const result = spawnSync(process.execPath, [entry, "run", "a file.test.ts"], {
    encoding: "utf8",
    env: hostEnv({ PATH: `${dir}:${process.env.PATH}` }),
  });
  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { marker: "1", args: ["run", "a file.test.ts"] });
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /^unshare --user --map-user=1000 --map-group=1000 -- true$/m);
  assert.match(calls, /^setpriv --pdeathsig TERM$/m);
  rmSync(dir, { recursive: true, force: true });
});

const namespaceWorks =
  process.platform === "linux" &&
  spawnSync("unshare", ["--user", "--map-user=1000", "--map-group=1000", "--", "setpriv", "--pdeathsig", "TERM", "true"]).status === 0;

test(
  "in a real namespace the tests are not root, and end when the parent is killed",
  { skip: namespaceWorks ? false : "this host does not allow user namespaces", timeout: 30_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "vitest-host-"));
    const entry = writeHostEntry(dir, "console.log(`${process.getuid()} ${process.pid}`); setInterval(() => {}, 1000);");
    const parent = spawn(process.execPath, [entry], { env: hostEnv(), stdio: ["ignore", "pipe", "inherit"] });
    const [line] = await once(parent.stdout, "data");
    const [uid, pid] = String(line).trim().split(" ").map(Number);
    assert.equal(uid, 1000);
    assert.notEqual(pid, parent.pid);
    // The pipe closes only when every process that holds it is gone, the child included.
    const closed = once(parent, "close");
    parent.kill("SIGKILL");
    await closed;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    rmSync(dir, { recursive: true, force: true });
  },
);
