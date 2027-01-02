import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { alreadyTested, collectEvidence, expectedJobs } from "../already-tested.mjs";

const SCRIPT = fileURLToPath(new URL("../already-tested.mjs", import.meta.url));
const WORKFLOW = readFileSync(new URL("../../.github/workflows/t3-ci.yml", import.meta.url), "utf8");
const NOTHING = { unit: false, build: false, server: false };
const ALL = { unit: true, build: true, server: true };
const HEAD = "a".repeat(40);
const NOW = Date.parse("2027-01-01T12:00:00Z");

// A small workflow with the same shape as t3-ci.yml, so these tests do not depend on today's shard count.
const workflow = (general = "[0, 1]", count = 2, serverNeeds = "changes, server_changes, server_tests_general, server_tests_serialized") => `name: t3-ci
jobs:
  changes:
    name: changes
  unit_core:
    name: unit-core
    needs: changes
  unit_ui:
    name: unit-ui
  unit:
    name: unit
    needs: [changes, unit_core, unit_ui]
  build:
    name: build
  server_changes:
    name: server-changes
  server_tests_general:
    name: server-tests-shard (general-server \${{ matrix.shard }})
    strategy:
      matrix:
        shard: ${general}
    steps:
      - run: pnpm run x --shard-index \${{ matrix.shard }} --shard-count ${count}
  server_tests_serialized:
    name: server-tests-shard (serialized \${{ matrix.shard }})
    strategy:
      matrix:
        shard: [0]
  server_tests:
    name: server-tests
    needs: [${serverNeeds}]
`;
const NAMES = [
  "changes", "unit-core", "unit-ui", "unit", "build", "server-changes",
  "server-tests-shard (general-server 0)", "server-tests-shard (general-server 1)",
  "server-tests-shard (serialized 0)", "server-tests",
];
const job = (name, extra = {}) => ({
  name, run_id: 7, run_attempt: 1, head_sha: HEAD, status: "completed", conclusion: "success",
  started_at: "2027-01-01T10:01:00Z", completed_at: "2027-01-01T10:05:00Z", ...extra,
});
const run = (extra = {}) => ({
  id: 7, path: ".github/workflows/t3-ci.yml", event: "pull_request", head_sha: HEAD, run_attempt: 1,
  status: "completed", conclusion: "success", run_started_at: "2027-01-01T10:00:00Z", ...extra,
});
function evidence({ jobs = NAMES.map((name) => job(name)), ...extra } = {}) {
  return { tree: "t", headTree: "t", head: HEAD, behindBy: 0, workflow: workflow(), runs: [run()], jobs, jobTotal: jobs?.length, now: NOW, ...extra };
}
const withJob = (name, extra) => NAMES.map((n) => job(n, n === name ? extra : {}));

test("complete evidence from one run: every group may be skipped", () => {
  assert.deepEqual(alreadyTested(evidence()), ALL);
});

test("a single missing shard means the server group runs again", () => {
  for (const shard of NAMES.filter((name) => name.startsWith("server-tests-shard"))) {
    const jobs = NAMES.filter((name) => name !== shard).map((name) => job(name));
    assert.deepEqual(alreadyTested(evidence({ jobs })), { ...ALL, server: false }, shard);
  }
});

test("a green server gate without shards does not count (#393, a pull request without server paths)", () => {
  const jobs = [
    ...NAMES.filter((name) => !name.includes("shard")).map((name) => job(name)),
    job("server-tests-shard (general-server ${{ matrix.shard }})", { conclusion: "skipped" }),
    job("server-tests-shard (serialized ${{ matrix.shard }})", { conclusion: "skipped" }),
  ];
  assert.deepEqual(alreadyTested(evidence({ jobs })), { ...ALL, server: false });
});

test("a green unit gate without the unit jobs does not count (documentation change)", () => {
  const jobs = NAMES.map((name) => job(name, name.startsWith("unit-") || name === "build" ? { conclusion: "skipped" } : {}));
  assert.deepEqual(alreadyTested(evidence({ jobs })), { unit: false, build: false, server: true });
});

test("failed, skipped, cancelled, unfinished, duplicate or unexpected jobs do not count", () => {
  const shard = "server-tests-shard (general-server 1)";
  for (const conclusion of ["failure", "skipped", "cancelled", "timed_out", "neutral", null]) {
    assert.equal(alreadyTested(evidence({ jobs: withJob(shard, { conclusion }) })).server, false, String(conclusion));
    assert.equal(alreadyTested(evidence({ jobs: withJob("unit-ui", { conclusion }) })).unit, false, String(conclusion));
  }
  assert.equal(alreadyTested(evidence({ jobs: withJob(shard, { status: "in_progress" }) })).server, false);
  assert.equal(alreadyTested(evidence({ jobs: [...NAMES.map((n) => job(n)), job(shard)] })).server, false);
  assert.equal(alreadyTested(evidence({ jobs: [...NAMES.map((n) => job(n)), job("server-tests-shard (general-server 2)")] })).server, false);
});

test("a job from another run, commit or attempt does not count", () => {
  for (const extra of [{ run_id: 8 }, { head_sha: "b".repeat(40) }, { run_attempt: 2 }]) {
    assert.equal(alreadyTested(evidence({ jobs: withJob("build", extra) })).build, false, JSON.stringify(extra));
  }
});

// GitHub lists jobs that a partial rerun did not repeat under the NEW attempt number.
// Only their start time shows that they ran before it.
test("a job carried over from an earlier attempt does not count", () => {
  const jobs = NAMES.map((name) => job(name, {
    run_attempt: 2, started_at: name === "unit-core" ? "2027-01-01T10:01:00Z" : "2027-01-01T10:31:00Z",
  }));
  const runs = [run({ run_attempt: 2, run_started_at: "2027-01-01T10:30:00Z" })];
  assert.deepEqual(alreadyTested(evidence({ runs, jobs })), { ...ALL, unit: false });
});

test("a run that is not one finished, green pull request run of t3-ci proves nothing", () => {
  for (const extra of [
    { path: ".github/workflows/other.yml" }, { event: "push" }, { event: "workflow_dispatch" }, { head_sha: "b".repeat(40) },
    { status: "in_progress" }, { conclusion: "failure" }, { conclusion: null }, { run_started_at: null },
  ]) assert.deepEqual(alreadyTested(evidence({ runs: [run(extra)] })), NOTHING, JSON.stringify(extra));
  assert.deepEqual(alreadyTested(evidence({ runs: [] })), NOTHING);
  // Two runs: the same commit may have been tested against another base branch.
  assert.deepEqual(alreadyTested(evidence({ runs: [run(), run({ id: 8 })] })), NOTHING);
});

test("other files, a branch that was behind, old evidence or a partial job list prove nothing", () => {
  for (const extra of [
    { headTree: "x" }, { tree: "", headTree: "" }, { behindBy: 1 }, { behindBy: undefined }, { jobTotal: 11 }, { jobTotal: undefined },
    { jobs: null }, { jobs: [] }, { runs: null }, { head: "" }, { workflow: "" }, { now: NOW + 25 * 3600_000 },
  ]) assert.deepEqual(alreadyTested(evidence(extra)), NOTHING, JSON.stringify(extra));
  assert.deepEqual(alreadyTested(), NOTHING);
  assert.deepEqual(alreadyTested(null), NOTHING);
});

test("the expected jobs come from the workflow file, and an unclear workflow proves nothing", () => {
  assert.deepEqual(expectedJobs(workflow("[0, 1, 2]", 3)).server, [
    "server-tests-shard (general-server 0)", "server-tests-shard (general-server 1)", "server-tests-shard (general-server 2)",
    "server-tests-shard (serialized 0)", "server-tests",
  ]);
  // The matrix grew: yesterday's complete set is today's subset.
  assert.equal(alreadyTested(evidence({ workflow: workflow("[0, 1, 2]", 3) })).server, false);
  // The matrix and the command disagree, a computed matrix, or a lane this script does not know.
  for (const bad of [
    workflow("[0, 1]", 3), workflow("${{ fromJSON(x) }}"),
    workflow("[0, 1]", 2, "changes, server_changes, server_tests_general, server_tests_serialized, server_tests_new"),
  ]) assert.deepEqual(alreadyTested(evidence({ workflow: bad })), NOTHING);
});

test("a needs list in a layout this script cannot read proves nothing", () => {
  const line = "    needs: [changes, server_changes, server_tests_general, server_tests_serialized]";
  const block = ["    needs:", ...["changes", "server_tests_general", "server_tests_serialized", "server_tests_new"].map((id) => `      - ${id}`)].join("\n");
  for (const other of [block, "    needs: # see below", "    needs: []", "    needs: &gate [changes]", "    # no needs at all"]) {
    const changed = workflow().replace(line, other);
    assert.notEqual(changed, workflow());
    assert.deepEqual(alreadyTested(evidence({ workflow: changed })), NOTHING, other);
  }
});

test("the real workflow gives a complete, usable job list", () => {
  const expected = expectedJobs(WORKFLOW);
  assert.ok(expected.unit.includes("unit") && expected.unit.length >= 3);
  assert.deepEqual(expected.build, ["build"]);
  assert.ok(expected.server.filter((name) => name.startsWith("server-tests-shard (")).length >= 2);
  assert.ok(!Object.values(expected).flat().some((name) => name.includes("${{")));
  const jobs = Object.values(expected).flat().map((name) => job(name));
  assert.deepEqual(alreadyTested(evidence({ workflow: WORKFLOW, jobs })), ALL);
});

// ---------------------------------------------------------------- reading GitHub

function fakeApi(overrides = {}) {
  const jobs = NAMES.map((name) => job(name));
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    for (const [part, value] of Object.entries(overrides)) {
      if (path.includes(part)) return typeof value === "function" ? value(path) : value;
    }
    if (path.endsWith("/pulls")) return [{ merged_at: "x", merge_commit_sha: "s", head: { sha: HEAD } }];
    if (path.includes("/compare/")) return { behind_by: 0 };
    if (path.includes("/git/commits/")) return { tree: { sha: "t" }, parents: [{ sha: "p" }] };
    if (path.includes("/runs?")) return { total_count: 1, workflow_runs: [run()] };
    const page = Number(/[?&]page=(\d+)/.exec(path)[1]);
    return { total_count: jobs.length, jobs: jobs.slice((page - 1) * 4, page * 4) };
  };
  return { api, calls };
}
const collect = (overrides) => {
  const { api, calls } = fakeApi(overrides);
  return collectEvidence({ api, repo: "o/r", sha: "s", workflow: workflow(), now: NOW, wait: async () => {} }).then((input) => ({ input, calls }));
};

test("the collector reads every page of the jobs of exactly one attempt", async () => {
  const { input, calls } = await collect();
  assert.deepEqual(alreadyTested(input), ALL);
  assert.equal(calls.filter((path) => path.includes("/runs/7/attempts/1/jobs")).length, 3);
});

test("the collector proves nothing when an answer is missing, malformed or an error", async () => {
  const boom = () => { throw new Error("502"); };
  for (const overrides of [
    { "/pulls": [] }, { "/pulls": { message: "no" } }, { "/runs?": { total_count: 0, workflow_runs: [] } }, { "/runs?": {} },
    { "/jobs": { total_count: 10, jobs: [] } }, { "/jobs": {} }, { "/compare/": {} }, { "/git/commits/": {} },
  ]) assert.deepEqual(alreadyTested((await collect(overrides)).input), NOTHING, JSON.stringify(overrides));
  for (const part of ["/pulls", "/runs?", "/jobs", "/compare/"]) {
    await assert.rejects(collect({ [part]: boom }), undefined, part);
  }
});

test("the command says false for every group when GitHub cannot be read", () => {
  const result = spawnSync(process.execPath, [SCRIPT, "--repo", "o/r", "--sha", "s"], {
    encoding: "utf8", env: { ...process.env, GH_TOKEN: "", GITHUB_API_URL: "http://127.0.0.1:1" },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "unit_tested=false\nbuild_tested=false\nserver_tested=false\n");
});
