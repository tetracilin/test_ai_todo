#!/usr/bin/env node
// Decides which test groups a push to beta may skip, because the same files already passed
// them in the merged pull request. Used by the `changes` job of .github/workflows/t3-ci.yml.
//
// A green required check is not enough: `server-tests` is green without running a single
// test when the pull request changed no server path, and one green shard is not the suite.
// A group counts only when EVERY job that the workflow file lists for it ran and succeeded
// in one attempt of one pull request run of t3-ci, on exactly these files. The expected jobs
// are read from the workflow file, so a new shard or lane needs no change here. Any doubt
// means "not tested", and the group runs.
//
// usage: GH_TOKEN=... node scripts/already-tested.mjs --repo <owner/name> --sha <pushed commit>
// stdout: unit_tested=, build_tested= and server_tested= lines for $GITHUB_OUTPUT. Always exit 0.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const WORKFLOW_PATH = ".github/workflows/t3-ci.yml";
// The runner image changes without a commit, so old evidence is from another environment.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
// gate = the required check; work = the jobs that do the testing.
const GROUPS = {
  unit: { gate: "unit", work: ["unit_core", "unit_ui"] },
  build: { gate: "build", work: [] },
  server: { gate: "server_tests", work: ["server_tests_general", "server_tests_serialized"] },
};
// Jobs a gate may need that decide what runs but test no code themselves.
const DECIDING_JOBS = new Set(["changes", "server_changes", "docs_checks"]);

// Reads only the plain layout that t3-ci.yml uses (the job has no installed YAML parser).
// Anything else throws, and then nothing is skipped.
function jobBlocks(workflow) {
  const blocks = new Map();
  let inJobs = false;
  let current = null;
  for (const line of String(workflow).split(/\r?\n/)) {
    if (/^\S/.test(line) && !line.startsWith("#")) inJobs = /^jobs:\s*$/.test(line);
    if (!inJobs) continue;
    const id = /^  ([A-Za-z_][\w-]*):\s*$/.exec(line)?.[1];
    if (id) blocks.set(id, (current = []));
    else current?.push(line);
  }
  return blocks;
}

function jobNames(id, lines) {
  const name = lines.map((line) => /^    name: (.+?)\s*$/.exec(line)?.[1]).find(Boolean);
  if (!name) throw new Error(`job ${id} has no plain name`);
  const start = lines.findIndex((line) => /^      matrix:/.test(line));
  if (start === -1) {
    if (name.includes("${{")) throw new Error(`job ${id}: computed name`);
    return [name];
  }
  const entries = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (!/^ {8}/.test(line)) break;
    entries.push(/^        (\w+): \[([^\]]+)\]\s*$/.exec(line));
  }
  if (entries.length !== 1 || !entries[0]) throw new Error(`job ${id}: the matrix is not one plain list`);
  const [, key, list] = entries[0];
  const values = list.split(",").map((value) => value.trim());
  const placeholder = `\${{ matrix.${key} }}`;
  if (!name.includes(placeholder)) throw new Error(`job ${id}: the name does not show its shard`);
  for (const [, count] of lines.join("\n").matchAll(/--shard-count\s+(\S+)/g)) {
    if (Number(count) !== values.length) throw new Error(`job ${id}: --shard-count ${count} but ${values.length} shards`);
  }
  const names = values.map((value) => name.replaceAll(placeholder, value));
  if (names.some((text) => text.includes("${{")) || new Set(names).size !== names.length) throw new Error(`job ${id}: unclear names`);
  return names;
}

/** The names of all jobs that must have run, per group. Throws when the workflow is unclear. */
export function expectedJobs(workflow) {
  const blocks = jobBlocks(workflow);
  const block = (id) => blocks.get(id) ?? (() => { throw new Error(`no job ${id}`); })();
  return Object.fromEntries(Object.entries(GROUPS).map(([group, { gate, work }]) => {
    const lines = block(gate).filter((line) => /^    needs\b/.test(line));
    const needs = /^    needs: (?:\[([\w, -]+)\]|([A-Za-z_][\w-]*))\s*$/.exec(lines[0] ?? "");
    // A gate without separate test jobs may need nothing. Any other layout could hide a job.
    if (lines.length > 1 || (!needs && (lines.length > 0 || work.length > 0))) throw new Error(`${gate}: its needs list is not one plain line`);
    const ids = (needs?.[1] ?? needs?.[2] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    const unknown = ids.filter((id) => !work.includes(id) && !DECIDING_JOBS.has(id));
    if (unknown.length > 0) throw new Error(`${gate} needs unknown jobs: ${unknown.join(", ")}`);
    return [group, [...work, gate].flatMap((id) => jobNames(id, block(id)))];
  }));
}

function nothing(reason) {
  console.error(`already-tested: ${reason}; every test group runs`);
  return { unit: false, build: false, server: false };
}

/**
 * input: {tree, headTree, head, behindBy, workflow, runs, jobs, jobTotal, now}
 * `runs` are all pull request runs of t3-ci for `head`; `jobs` all jobs of the latest attempt.
 */
export function alreadyTested(input) {
  const { tree, headTree, head, behindBy, workflow, runs, jobs, jobTotal, now } = input ?? {};
  if (!tree || tree !== headTree) return nothing("the pushed files are not the files of the pull request");
  // CI tests the pull request merged into its base. That equals the head only when it was up to date.
  if (behindBy !== 0) return nothing("the pull request was behind its base");
  if (!Array.isArray(runs) || runs.length !== 1) return nothing("there is not exactly one pull request run");
  const [run] = runs;
  const attemptStart = Date.parse(run?.run_started_at);
  if (!head || run.head_sha !== head || run.path !== WORKFLOW_PATH || run.event !== "pull_request") return nothing("the run is not t3-ci of this pull request");
  if (run.status !== "completed" || run.conclusion !== "success" || !Number.isFinite(attemptStart)) return nothing("the run is not finished and green");
  if (!(now - attemptStart <= MAX_AGE_MS)) return nothing("the run is older than a day");
  if (!Array.isArray(jobs) || jobs.length === 0 || jobs.length !== jobTotal) return nothing("the job list is incomplete");

  let expected;
  try {
    expected = expectedJobs(workflow);
  } catch (error) {
    return nothing(error.message);
  }
  // GitHub gives jobs that a partial rerun did not repeat the new attempt number too. Their
  // start time shows that they belong to an earlier attempt.
  const passed = (job) =>
    job.run_id === run.id && job.head_sha === head && job.run_attempt === run.run_attempt &&
    job.status === "completed" && job.conclusion === "success" && Date.parse(job.started_at) >= attemptStart;
  const shardPrefixes = new Set(expected.server.filter((name) => name.includes(" (")).map((name) => name.split(" (")[0]));
  return Object.fromEntries(Object.entries(expected).map(([group, names]) => {
    const extra = group === "server" && jobs.some((job) => shardPrefixes.has(String(job.name).split(" (")[0]) && !names.includes(job.name));
    const missing = names.filter((name) => {
      const found = jobs.filter((job) => job.name === name);
      return found.length !== 1 || !passed(found[0]);
    });
    if (extra || missing.length > 0) console.error(`already-tested: ${group} runs again; ${extra ? "unexpected shard" : `no proof for ${missing.join(", ")}`}`);
    return [group, !extra && missing.length === 0];
  }));
}

/** Reads the evidence from GitHub. `api(path)` returns parsed JSON and throws on any error. */
export async function collectEvidence({ api, repo, sha, workflow, now = Date.now(), wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  let head;
  // GitHub links the merge commit to its pull request a moment after the push.
  for (let attempt = 0; attempt < 4 && !head; attempt += 1) {
    if (attempt > 0) await wait(5000);
    const pulls = await api(`repos/${repo}/commits/${sha}/pulls`);
    head = Array.isArray(pulls) ? pulls.find((pull) => pull.merged_at && pull.merge_commit_sha === sha)?.head?.sha : undefined;
  }
  if (!head) return {};
  const pushed = await api(`repos/${repo}/git/commits/${sha}`);
  const headCommit = await api(`repos/${repo}/git/commits/${head}`);
  const parent = pushed?.parents?.[0]?.sha;
  if (!parent) return {};
  const behindBy = (await api(`repos/${repo}/compare/${parent}...${head}`))?.behind_by;
  const found = await api(`repos/${repo}/actions/workflows/t3-ci.yml/runs?head_sha=${head}&event=pull_request&per_page=100`);
  const runs = found?.workflow_runs;
  const input = { tree: pushed?.tree?.sha, headTree: headCommit?.tree?.sha, head, behindBy, workflow, runs, now };
  if (!Array.isArray(runs) || runs.length !== 1 || found.total_count !== 1) return { ...input, runs: [] };
  const jobs = [];
  let jobTotal;
  for (let page = 1; page <= 20; page += 1) {
    const answer = await api(`repos/${repo}/actions/runs/${runs[0].id}/attempts/${runs[0].run_attempt}/jobs?per_page=100&page=${page}`);
    if (!Array.isArray(answer?.jobs)) return input;
    jobTotal = answer.total_count;
    jobs.push(...answer.jobs);
    if (answer.jobs.length === 0 || jobs.length >= jobTotal) break;
  }
  return { ...input, jobs, jobTotal };
}

async function githubApi(path) {
  const response = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}/${path}`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${process.env.GH_TOKEN}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
  return response.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = (name) => process.argv[process.argv.indexOf(name) + 1];
  let tested;
  try {
    const workflow = readFileSync(new URL(`../${WORKFLOW_PATH}`, import.meta.url), "utf8");
    tested = alreadyTested(await collectEvidence({ api: githubApi, repo: option("--repo"), sha: option("--sha"), workflow }));
  } catch (error) {
    tested = nothing(error instanceof Error ? error.message : String(error));
  }
  for (const group of ["unit", "build", "server"]) console.log(`${group}_tested=${tested[group]}`);
}
