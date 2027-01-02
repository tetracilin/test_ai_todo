import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compare, dependents, predict, projectsOf, workspaceOf } from "../test-impact.mjs";

const SCRIPT = fileURLToPath(new URL("../test-impact.mjs", import.meta.url));
const pkg = (name, ...deps) => JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((dep) => [dep, "workspace:*"])) });
const TREE = {
  "package.json": pkg("root"),
  "packages/shared/package.json": pkg("@p/shared"),
  "packages/shared/src/index.ts": "export const a = 1;",
  "packages/shared/src/index.test.ts": 'import { a } from "./index.js";',
  "packages/db/package.json": pkg("@p/db", "@p/shared"),
  "packages/db/src/client.ts": 'import "@p/shared";',
  "packages/db/src/schema/x.ts": "",
  "packages/db/src/client.test.ts": 'import "./client.js";',
  "packages/lone/package.json": pkg("@p/lone"),
  "packages/lone/src/lone.test.ts": "",
  "server/package.json": pkg("@p/server", "@p/db"),
  "server/src/app.ts": 'import "./route.js"; import "@p/db";',
  "server/src/route.ts": "",
  "server/src/other.ts": "",
  "server/src/prompt.md": "",
  "server/src/__tests__/app.test.ts": 'import "../app.js";',
  "server/src/__tests__/other.test.ts": 'import "../other.js";',
  "server/src/__tests__/scan.test.ts": 'import { readdirSync } from "node:fs"; readdirSync("x");',
  "server/src/__tests__/lazy.test.ts": "const m = await import(name);",
  "ui/package.json": pkg("@p/ui", "@p/shared"),
  "ui/src/Button.tsx": "",
  "ui/src/Page.tsx": 'import { Button } from "@/Button";',
  "ui/src/Page.test.tsx": 'vi.mock("./x"); import { Page } from "./Page";',
  "ui/src/Alone.test.tsx": 'import "react";',
  "ui/src/x.ts": "",
  "ui/src/docs.test.ts": 'readFileSync("../../technical-spec/a.md")',
  "technical-spec/a.md": "", "docs/b.md": "", "backlog.md": "", "tests/e2e/a.spec.ts": "", "weird/file.bin": "",
};
const files = new Map(Object.entries(TREE));
const projects = ["packages/shared", "packages/db", "packages/lone", "server", "ui"];
const run = (paths, extra = {}) => predict({ files, projects, changes: [paths].flat().map((item) => (typeof item === "string" ? { status: "M", path: item } : item)), ...extra });
const names = (result) => result.tests.map((file) => path.basename(file).replace(/\.test\.tsx?$/, ""));

test("packages that use a package, also through another one", () => {
  const packages = workspaceOf(files);
  assert.deepEqual([...dependents(packages, "@p/shared")].sort(), ["@p/db", "@p/server", "@p/shared", "@p/ui"]);
  assert.deepEqual([...dependents(packages, "@p/ui")], ["@p/ui"]);
});

test("an isolated UI change selects the UI tests that reach it", () => {
  const result = run("ui/src/Button.tsx");
  assert.equal(result.mode, "selected");
  assert.deepEqual(names(result), ["Page"]);
  assert.equal(result.total, 10);
});

test("a server file selects its importers and every test that cannot be judged", () => {
  const result = run("server/src/route.ts");
  assert.deepEqual(names(result), ["app", "lazy", "scan"]);
  assert.equal(result.unknowns.length, 2);
});

test("a shared contract selects everything in the packages that use it", () => {
  assert.deepEqual(names(run("packages/shared/src/index.ts")), ["client", "index", "app", "lazy", "other", "scan", "Alone", "Page", "docs"]);
  assert.ok(!names(run("packages/shared/src/index.ts")).includes("lone"));
});

test("database schema, manifests, harness, CI, auth, renames, deletions and unknown paths select everything", () => {
  const all = ["packages/db/src/schema/x.ts", "packages/db/src/migrations/0001_a.sql", "pnpm-lock.yaml", "ui/package.json", "vitest.config.ts", "scripts/x.mjs",
    ".github/workflows/t3-ci.yml", "server/src/services/authz.ts", "packages/shared/src/company-access.ts", "ui/src/test/setup/render.ts", "weird/file.bin", "tests/e2e/a.spec.ts",
    { status: "D", path: "server/src/gone.ts" }, { status: "R100", path: "ui/src/New.tsx" }, { status: "T", path: "ui/src/x.ts" }];
  for (const change of all) {
    const result = run([change, "ui/src/Button.tsx"]);
    assert.deepEqual([result.mode, result.tests.length], ["full", 10], JSON.stringify(change));
  }
  assert.equal(run([]).mode, "full", "an empty diff is an error, not a free pass");
});

test("documents select only the tests that read them; Markdown inside a package is runtime data", () => {
  assert.deepEqual([run("backlog.md").mode, run("docs/b.md").mode], ["none", "none"]);
  assert.deepEqual(names(run("technical-spec/a.md")), ["docs"]);
  assert.deepEqual(names(run("server/src/prompt.md")), ["app", "lazy", "other", "scan"]);
});

test("a changed test and a test that failed before are always selected", () => {
  assert.deepEqual(names(run("ui/src/Alone.test.tsx")), ["Alone"]);
  assert.deepEqual(names(run("backlog.md", { failures: ["server/src/__tests__/other.test.ts", "server/src/__tests__/removed.test.ts"] })), ["other"]);
});

test("an import that cannot be resolved makes the test unclear, so it is selected", () => {
  const broken = new Map(files).set("ui/src/Alone.test.tsx", 'import "./generated/contract";');
  const result = predict({ files: broken, projects, changes: [{ status: "M", path: "ui/src/Button.tsx" }] });
  assert.deepEqual(names(result), ["Alone", "Page"]);
  assert.match(result.unknowns[0], /cannot resolve/);
});

test("compare: a failure outside the prediction is a miss; no failure proves nothing", () => {
  const prediction = run("ui/src/Button.tsx");
  const seen = { id: 1, prediction, failed: ["ui/src/Page.test.tsx"] };
  assert.equal(compare([seen]).exposure.verdict, "no miss so far");
  const missed = compare([seen, { id: 2, prediction, failed: ["server/src/__tests__/app.test.ts"] }]);
  assert.deepEqual(missed.missed, [{ id: 2, test: "server/src/__tests__/app.test.ts", mode: "selected" }]);
  assert.match(missed.exposure.verdict, /do not narrow/);
  assert.match(compare([{ id: 3, prediction, failed: [] }]).exposure.verdict, /unknown/);
  assert.match(compare([{ id: 4, prediction: run("pnpm-lock.yaml"), failed: ["ui/src/Page.test.tsx"] }]).exposure.verdict, /unknown/, "a full prediction cannot miss");
  assert.deepEqual(compare([{ id: 5, prediction, failed: null }]).unreadable, [5]);
});

test("the discord bridge is a project of its own; failures of suites that are not modelled are named, not missed", () => {
  const bridge = new Map(files).set("vitest.config.ts", 'projects: ["ui"]').set("discord-bridge/package.json", pkg("discord-bridge"))
    .set("discord-bridge/vitest.config.ts", "").set("discord-bridge/src/config.ts", "").set("discord-bridge/src/config.test.ts", 'import "./config.js";').set("discord-bridge/src/health.test.ts", "");
  assert.deepEqual(projectsOf(bridge), ["ui", "discord-bridge"]);
  const result = predict({ files: bridge, projects: projectsOf(bridge), changes: [{ status: "M", path: "discord-bridge/src/config.ts" }] });
  assert.deepEqual(result.tests, ["discord-bridge/src/config.test.ts"]);
  const seen = compare([{ id: 1, prediction: result, failed: ["scripts/__tests__/x.test.mjs", "packages/mcp-server/src/a.test.ts", "ui/src/Page.test.tsx"] }]);
  assert.deepEqual(seen.outOfScope.map((entry) => entry.test), ["scripts/__tests__/x.test.mjs", "packages/mcp-server/src/a.test.ts"]);
  assert.deepEqual([seen.missed.map((entry) => entry.test), seen.failures], [["ui/src/Page.test.tsx"], 1]);
});

test("the command reads two commits from git, and says so when it cannot", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "impact-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "pipe" });
  const call = (...args) => JSON.parse(execFileSync(process.execPath, [SCRIPT, "predict", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } }));
  try {
    for (const [file, text] of [...files, ["vitest.config.ts", `projects: [${projects.map((dir_) => `"${dir_}"`)}]`]]) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "a");
    writeFileSync(path.join(dir, "ui/src/Button.tsx"), "// é\nexport {};");
    git("commit", "-q", "-am", "b");
    assert.deepEqual(call("--base", "HEAD^1", "--head", "HEAD").tests, ["ui/src/Page.test.tsx"]);
    git("mv", "ui/src/Button.tsx", "ui/src/Knob.tsx");
    git("commit", "-q", "-m", "c");
    assert.equal(call("--base", "HEAD^1", "--head", "HEAD").mode, "full");
    const unread = call("--base", "nothing", "--head", "HEAD");
    assert.equal(unread.mode, "unreadable", "no prediction is not the prediction \"everything\"");
    const result = compare([{ id: 9, prediction: unread, failed: ["ui/src/Page.test.tsx"] }]);
    assert.deepEqual([result.unreadable, result.missed, result.failures], [[9], [], 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
