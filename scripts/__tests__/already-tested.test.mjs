import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { alreadyTested } from "../already-tested.mjs";

const SCRIPT = fileURLToPath(new URL("../already-tested.mjs", import.meta.url));
const ok = (name, conclusion = "success", appId = 15368) => ({ name, conclusion, appId });
const SHARDS = [ok("server-tests-shard (general-server 0)"), ok("server-tests-shard (serialized 0)")];
const UNIT = [ok("unit"), ok("unit-core"), ok("unit-ui")];
const GATES = [...UNIT, ok("build"), ok("build-image"), ok("server-tests")];
const GREEN = [...GATES, ...SHARDS];
const NOTHING = { unit: false, build: false, server: false };
const decide = (checkRuns, extra = {}) => alreadyTested({ tree: "a", headTree: "a", checkRuns, ...extra });

test("same files and every group ran and passed: all may be skipped", () => {
  assert.deepEqual(decide(GREEN), { unit: true, build: true, server: true });
});

test("a green server gate without shards does not count (pull request without server paths)", () => {
  const skipped = [
    ok("server-tests-shard (general-server ${{ matrix.shard }})", "skipped"),
    ok("server-tests-shard (serialized ${{ matrix.shard }})", "skipped"),
  ];
  assert.deepEqual(decide([...GATES, ...skipped]), { unit: true, build: true, server: false });
  assert.deepEqual(decide(GATES), { unit: true, build: true, server: false });
});

test("a build that was skipped for docs does not count", () => {
  const docs = [...UNIT, ok("build", "skipped"), ok("build-image", "skipped"), ok("server-tests")];
  assert.deepEqual(decide(docs), { unit: true, build: false, server: false });
});

test("a green unit gate without the unit jobs does not count (documentation change)", () => {
  const docs = [
    ok("unit"), ok("docs-checks"), ok("unit-core", "skipped"), ok("unit-ui", "skipped"),
    ok("build", "skipped"), ok("build-image", "skipped"), ok("server-tests"),
  ];
  assert.deepEqual(decide(docs), NOTHING);
  assert.equal(decide([ok("unit"), ok("unit-core")]).unit, false);
});

test("a failed, cancelled or unfinished check does not count", () => {
  for (const conclusion of ["failure", "cancelled", null]) {
    assert.equal(decide([...GREEN.slice(1), ok("unit", conclusion)]).unit, false);
    assert.equal(decide([...GREEN, ok("server-tests-shard (serialized 1)", conclusion)]).server, false);
  }
});

test("a check from another app does not count", () => {
  assert.equal(decide([...GREEN.slice(1), ok("unit", "success", 1)]).unit, false);
});

test("different files, missing data or no data: nothing is skipped", () => {
  assert.deepEqual(decide(GREEN, { headTree: "b" }), NOTHING);
  assert.deepEqual(decide(GREEN, { tree: "", headTree: "" }), NOTHING);
  assert.deepEqual(decide(null), NOTHING);
  assert.deepEqual(decide([]), NOTHING);
  assert.deepEqual(alreadyTested(), NOTHING);
});

test("the command prints one line per group and survives unreadable input", () => {
  const run = (input) => spawnSync(process.execPath, [SCRIPT], { input, encoding: "utf8" });
  const good = run(JSON.stringify({ tree: "a", headTree: "a", checkRuns: GREEN }));
  assert.equal(good.stdout, "unit_tested=true\nbuild_tested=true\nserver_tested=true\n");
  for (const input of ["", "null", "not json"]) {
    const bad = run(input);
    assert.equal(bad.status, 0);
    assert.equal(bad.stdout, "unit_tested=false\nbuild_tested=false\nserver_tested=false\n");
  }
});
