#!/usr/bin/env node
/**
 * test-impact.mjs - SHADOW ONLY. Predicts which tests a change can affect. It switches nothing off:
 * t3-ci.yml prints the prediction, every required test still runs, and `compare` counts the misses.
 *
 *   node scripts/test-impact.mjs predict --base <sha> --head <sha> [--failures <json list of test files>]
 *   node scripts/test-impact.mjs compare < records.json    [{id, prediction, failed: [test files]}]
 *
 * It reads both commits from git, so it can be replayed on old commits without a checkout.
 * Rule: a reason to doubt selects more, never less. `full` means every test in `scope`: the vitest
 * projects of vitest.config.ts and discord-bridge. Script tests (node --test, python) are not
 * modelled; they always run. `unreadable` means that there is no prediction.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const posix = path.posix;
const SOURCE = /\.(ts|tsx|mts|js|mjs|cjs)$/;
const TEST = /\.test\.(ts|tsx)$/;
// A change here can affect any test, or no rule can say which.
const FULL = [
  [/(^|\/)package\.json$|^pnpm-(lock|workspace)\.yaml$|^\.npmrc$|^patches\//, "manifest or lockfile"],
  [/(^|\/)(vitest|vite)[\w.-]*\.(ts|mts|js|mjs)$|(^|\/)tsconfig[\w.-]*\.json$|^scripts\/|(^|\/)(test-)?(setup|helpers?|fixtures?|support)[\w.-]*\//, "test harness or shared fixture"],
  [/^\.github\/|^Dockerfile|^docker|^deploy/, "CI or deployment"],
  [/^packages\/db\/src\/(migrations|schema)\/|\.sql$/, "database schema"],
  [/^(server|packages|cli)\/.*(auth|permission|tenan|company-access|company-scope|secret|credential|session)/i, "authentication or tenancy"],
];
// Tests that look for files at run time depend on files that no import shows.
const DISCOVERS = /\b(readdirSync|readdir|opendir|globSync|fast-glob|import\.meta\.glob|execFileSync|execSync|spawnSync|spawn)\b/;

export function workspaceOf(files) {
  const packages = new Map(); // name -> {dir, deps}
  for (const [file, text] of files) {
    if (!file.endsWith("package.json") || file.includes("node_modules")) continue;
    try {
      const json = JSON.parse(text);
      const deps = Object.keys({ ...json.dependencies, ...json.devDependencies, ...json.peerDependencies, ...json.optionalDependencies });
      if (json.name) packages.set(json.name, { dir: posix.dirname(file), deps });
    } catch {
      return null;
    }
  }
  return packages;
}

/** All packages that use `name`, directly or through others, and `name` itself. */
export function dependents(packages, name) {
  const found = new Set([name]);
  for (let size = 0; size !== found.size; ) {
    size = found.size;
    for (const [other, { deps }] of packages) if (deps.some((dep) => found.has(dep))) found.add(other);
  }
  return found;
}

function importsOf(text) {
  const found = [];
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bvi\.(?:mock|doMock|importActual)(?:<[^>]*>+)?\s*\(\s*(?:import\(\s*)?|\bimportActual(?:<[^>]*>+)?\s*\(\s*)["']([^"'\n]+)["']/g)) found.push(match[1]);
  return { found, dynamic: /\bimport\s*\(\s*(?!\s*(\/\*[^*]*\*\/\s*)?["'])[^)\s]/.test(text) };
}

export function predict({ changes, files, projects, failures = [] }) {
  const tests = [...files.keys()].filter((file) => TEST.test(file) && projects.some((dir) => file.startsWith(`${dir}/`)));
  const projectOf = (file) => projects.filter((dir) => file.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)[0];
  const unknowns = [];
  const full = (reason) => ({ mode: "full", reasons: [reason], unknowns, scope: projects, tests: tests.sort(), total: tests.length });
  if (changes.length === 0) return full("no changed file was found");
  for (const { status, path: file } of changes) {
    if (!/^[AM]$/.test(status)) return full(`${file}: renamed, deleted or unusual change (${status})`);
    const hit = FULL.find(([pattern]) => pattern.test(file) && !(TEST.test(file) && files.has(file)));
    if (hit) return full(`${file}: ${hit[1]}`);
  }
  const packages = workspaceOf(files);
  if (!packages) return full("a package.json cannot be read");
  const packageAt = (file) => [...packages].filter(([, { dir }]) => dir !== "." && file.startsWith(`${dir}/`)).sort((a, b) => b[1].dir.length - a[1].dir.length)[0]?.[0];

  // Which files does each test reach? "pkg:<name>" stands for a whole workspace package.
  const nodes = new Map();
  const resolve = (from, spec) => {
    if (spec.startsWith("@/")) spec = `/${posix.join(projectOf(from) ?? "", "src", spec.slice(2))}`;
    else if (!spec.startsWith(".")) {
      const name = [...packages.keys()].filter((key) => spec === key || spec.startsWith(`${key}/`)).sort((a, b) => b.length - a.length)[0];
      return name ? [`pkg:${name}`] : [];
    }
    const target = (spec.startsWith("/") ? spec.slice(1) : posix.join(posix.dirname(from), spec)).replace(/[?#].*$/, "");
    const stem = target.replace(/\.(js|jsx|mjs)$/, "");
    const hit = [target, ...[".ts", ".tsx", ".mts", ".js", ".mjs", ".json", "/index.ts", "/index.tsx"].map((end) => stem + end)].find((name) => files.has(name));
    return hit ? [hit] : null;
  };
  const edges = (file) => {
    if (nodes.has(file)) return nodes.get(file);
    const text = files.get(file) ?? "";
    const node = { to: [], unsure: null, text };
    nodes.set(file, node);
    if (!SOURCE.test(file)) return node;
    const { found, dynamic } = importsOf(text);
    if (dynamic) node.unsure = `${file}: computed import`;
    for (const spec of found) {
      const to = resolve(file, spec);
      if (to) node.to.push(...to);
      else node.unsure ??= `${file}: cannot resolve ${spec}`;
    }
    return node;
  };
  const reach = (test) => {
    const seen = new Set([test]);
    let unsure = DISCOVERS.test(files.get(test) ?? "") ? `${test}: looks for files or starts programs` : null;
    for (const file of seen) {
      if (file.startsWith("pkg:")) continue;
      const node = edges(file);
      unsure ??= node.unsure;
      for (const to of node.to) seen.add(to);
    }
    return { seen, unsure };
  };

  const reasons = new Set();
  const selected = new Set();
  const take = (test, reason) => { if (!selected.has(test)) { selected.add(test); reasons.add(reason); } };
  for (const file of failures) if (files.has(file)) take(file, "failed before and not yet passed");

  const local = new Set(); // changed files inside a project
  const wide = new Set(); // packages whose dependents run completely
  const mentions = []; // files that tests can only know by name
  for (const { path: file } of changes) {
    if (TEST.test(file) && projectOf(file)) { take(file, "changed test"); continue; }
    const inert = /^(docs|technical-spec)\//.test(file) || /^[^/]+\.md$/.test(file);
    const owner = packageAt(file);
    if (inert) mentions.push(file);
    else if (owner && projectOf(file)) { local.add(file); wide.add(owner); mentions.push(file); }
    else return full(`${file}: no rule for this path`);
  }
  const affected = new Set();
  for (const name of wide) for (const other of dependents(packages, name)) if (other !== name) affected.add(packages.get(other).dir);

  for (const test of tests) {
    const dir = projectOf(test);
    if ([...affected].some((other) => dir === other || test.startsWith(`${other}/`))) { take(test, `uses a changed package (${dir})`); continue; }
    const text = files.get(test) ?? "";
    const named = mentions.find((file) => text.includes(posix.basename(file)) || (/^(docs|technical-spec)\//.test(file) && text.includes(`${file.split("/")[0]}/`)));
    if (named) { take(test, `names a changed file (${named})`); continue; }
    if (![...local].some((file) => projectOf(file) === dir)) continue;
    const { seen, unsure } = reach(test);
    if ([...local].some((file) => seen.has(file))) take(test, `imports a changed file (${dir})`);
    else if ([...local].some((file) => !SOURCE.test(file))) take(test, `a changed file is not source code (${dir})`);
    else if (unsure) { unknowns.push(unsure); take(test, `cannot be judged (${dir})`); }
  }
  return { mode: selected.size === 0 ? "none" : "selected", reasons: [...reasons], unknowns: [...new Set(unknowns)], scope: projects, tests: [...selected].sort(), total: tests.length };
}

/**
 * records: [{id, prediction, failed}]. A miss is a real failure outside the prediction.
 * A failure of a suite that the prediction does not model is listed in `outOfScope`, and a record
 * without a readable prediction or log in `unreadable`. Neither says anything about misses.
 */
export function compare(records) {
  const out = { runs: records.length, runsWithFailure: 0, failures: 0, missed: [], outOfScope: [], unreadable: [], byMode: {}, exposure: {} };
  for (const { id, prediction, failed: all } of records) {
    if (prediction.mode === "unreadable") { out.unreadable.push(id); continue; }
    const modelled = (test) => !prediction.scope || (TEST.test(test) && prediction.scope.some((dir) => test.startsWith(`${dir}/`)));
    const failed = all && all.filter(modelled);
    for (const test of all ?? []) if (!modelled(test)) out.outOfScope.push({ id, test });
    const mode = (out.byMode[prediction.mode] ??= { runs: 0, failures: 0, selected: 0, total: 0 });
    mode.runs += 1;
    mode.selected += prediction.tests.length;
    mode.total += prediction.total;
    if (failed === null) { out.unreadable.push(id); continue; }
    if (failed.length > 0) out.runsWithFailure += 1;
    for (const test of failed) {
      out.failures += 1;
      mode.failures += 1;
      if (!prediction.tests.includes(test)) out.missed.push({ id, test, mode: prediction.mode });
    }
  }
  // Only a narrowed prediction can miss. Without failures there, nothing is proven.
  const narrow = ["selected", "none"].reduce((sum, mode) => sum + (out.byMode[mode]?.failures ?? 0), 0);
  out.exposure = { failuresUnderANarrowPrediction: narrow, verdict: out.missed.length > 0 ? "misses found: do not narrow" : narrow === 0 ? "unknown: no failure tested a narrow prediction" : "no miss so far" };
  return out;
}

// ---------------------------------------------------------------- git

const git = (args, input) => execFileSync("git", args, { input, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });

export function readTree(commit) {
  const names = git(["ls-tree", "-r", "-z", "--name-only", commit]).toString().split("\0").filter(Boolean);
  const wanted = names.filter((name) => (SOURCE.test(name) || name.endsWith("package.json")) && !name.includes("/dist/"));
  const raw = git(["cat-file", "--batch"], wanted.map((name) => `${commit}:${name}\n`).join(""));
  const files = new Map(names.map((name) => [name, ""]));
  let at = 0;
  for (const name of wanted) {
    const end = raw.indexOf(10, at);
    const size = Number(raw.subarray(at, end).toString().split(" ")[2]);
    if (!Number.isInteger(size)) throw new Error(`cannot read ${name}`);
    files.set(name, raw.subarray(end + 1, end + 1 + size).toString());
    at = end + 1 + size + 1;
  }
  return files;
}

export function projectsOf(files) {
  const block = /projects\s*:\s*\[([^\]]*)\]/.exec(files.get("vitest.config.ts") ?? "");
  const dirs = block ? [...block[1].replace(/\/\/.*$/gm, "").matchAll(/"([^"]+)"/g)].map((match) => match[1]) : [];
  if (dirs.length === 0) throw new Error("no projects in vitest.config.ts");
  // Not a workspace package: it has its own lockfile, and the unit job runs it separately.
  if (files.has("discord-bridge/vitest.config.ts")) dirs.push("discord-bridge");
  return dirs;
}

export function changesBetween(base, head) {
  // --no-renames would hide a rename as add + delete; both spellings end in `full`.
  const parts = git(["diff", "--name-status", "-z", "--find-renames", base, head]).toString().split("\0").filter(Boolean);
  const changes = [];
  while (parts.length > 0) {
    const status = parts.shift();
    const file = parts.shift();
    changes.push({ status, path: /^[RC]/.test(status) ? parts.shift() : file });
  }
  return changes;
}

export function predictCommit(base, head, failures = []) {
  const files = readTree(head);
  return predict({ changes: changesBetween(base, head), files, projects: projectsOf(files), failures });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  if (args[0] === "compare") console.log(JSON.stringify(compare(JSON.parse(readFileSync(0, "utf8"))), null, 1));
  else if (args[0] === "predict" && option("--base") && option("--head")) {
    let result;
    try {
      result = predictCommit(option("--base"), option("--head"), option("--failures") ? JSON.parse(readFileSync(option("--failures"), "utf8")) : []);
    } catch (error) {
      result = { mode: "unreadable", reasons: [`the change could not be read, so there is no prediction: ${error.message}`], unknowns: [], tests: [], total: 0 };
    }
    console.log(JSON.stringify(result));
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Test selection (shadow, nothing was skipped)\n\nPrediction: **${result.mode}**, ${result.tests.length} of ${result.total} test files. ${result.unknowns.length} unclear.\n\n${result.reasons.slice(0, 15).map((reason) => `- ${reason}`).join("\n")}\n`);
    }
  } else {
    console.error("usage: node scripts/test-impact.mjs predict --base <sha> --head <sha> [--failures <file>] | compare < records.json");
    process.exit(2);
  }
}
