#!/usr/bin/env node
/**
 * agent-merge-queue.mjs
 *
 * The one merge coordinator per target branch. Only this script updates a pull request
 * branch or switches auto-merge on. Reviewer, sweep and owner helpers ADMIT work; they do
 * not act on it. Run by .github/workflows/t3-agent-sweep.yml.
 *
 *   automatic work  the reviewer's PASS for exactly this change, still eligible at today's dial
 *   owner work      a request comment by the repository owner for exactly this change
 *
 * A request is a place in the line, never an approval: auto-merge needs the reviewer's PASS for
 * an eligible change or the owner's override on the exact head, and the required check
 * `agent-review`. This script sets none of them. It advances one
 * pull request per base, the leader. beta and develop do not wait for each other.
 *
 * The lease is a commit on refs/t3/merge-queue/<base>. GitHub moves that ref only forward, so
 * of two writers that start from the same lease one loses. The commit message holds the state
 * (leader, tenure, demotions), so a new run continues where a crashed one stopped.
 *
 * CLI: node scripts/agent-merge-queue.mjs --repo <owner/name> [--base beta]... [--dry-run]
 *      env GH_TOKEN (reads), APP_TOKEN (writes), AUTOMATION, DIAL, OWNER, FACTORY_APP, RUN_KEY
 * --dry-run reads GitHub and prints what it would do. It writes nothing, not even the lease.
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { GATED_BASES, HOLD_LABEL, NEEDS_HUMAN_LABEL, REWORK_LABEL, checksState, parseMarker } from "./agent-merge-policy.mjs";
import { LABELS } from "./agent-state.mjs";

const MINUTE = 60_000;
export const LIMITS = Object.freeze({
  leaseMs: 10 * MINUTE, // the job limit of the sweep
  tenureMs: 90 * MINUTE, // how long one leader may hold the line
  noCiMs: 15 * MINUTE, // an up-to-date head on which no check runs
  overtakeMs: 60 * MINUTE, // up-to-date work may pass the first in line until that one waited this long
  maxDemotions: 3,
});

// ---------------------------------------------------------------- owner requests

const REQUEST_LINE = /^<!-- t3-merge-request v1 action=(queue|withdraw) base=(beta|develop) pr=(\d+) head=([0-9a-f]{40}) patch=([0-9a-f]{40}) how=(squash|merge) expires=(\S+) -->$/;

/** The live request of a pull request, or null. Only comments of the repository owner count. */
export function liveRequest({ comments, owner, pr, now }) {
  let live = null;
  for (const comment of comments ?? []) {
    if (!owner || comment.author !== owner) continue;
    const last = String(comment.body ?? "").replace(/\r\n/g, "\n").trimEnd().split("\n").at(-1).trim();
    const match = REQUEST_LINE.exec(last);
    if (!match || Number(match[3]) !== pr.number || match[2] !== pr.baseRefName) continue;
    const request = { patch: match[5], how: match[6], head: match[4], expiresAt: Date.parse(match[7]), createdAt: Date.parse(comment.createdAt) };
    if (match[1] === "withdraw") live = null;
    // The same request twice keeps its first place in the line.
    else if (live && live.patch === request.patch && live.how === request.how) live = { ...live, expiresAt: request.expiresAt };
    else live = request;
  }
  return live && live.expiresAt > now ? live : null;
}

// ---------------------------------------------------------------- admission

const names = (pr) => (pr.labels ?? []).map((label) => (typeof label === "string" ? label : label?.name));

/** May this pull request be in the line now? {ok, kind, approved, how, readyAt, patch} or {ok: false, reason}. */
export function admission(pr, { now = Date.now(), owner } = {}) {
  const no = (reason) => ({ ok: false, reason });
  const labels = names(pr);
  const patch = pr.policy?.patchId;
  if (pr.state && pr.state !== "OPEN") return no("not open");
  if (pr.isDraft) return no("draft");
  if (pr.isCrossRepository) return no("fork");
  if (labels.includes(HOLD_LABEL)) return no("held by label");
  if (pr.mergeStateStatus === "DIRTY") return no("conflict");
  if (!patch) return no("the change could not be read");
  const reviews = (pr.comments ?? [])
    .filter((comment) => comment.author === "github-actions[bot]")
    .map((comment) => ({ ...parseMarker(comment.body), at: Date.parse(comment.createdAt) }))
    .filter((marker) => marker.sha);
  const blocking = (marker) => ["FAIL", "NEEDS_HUMAN"].includes(marker.verdict);
  const overridden = reviews.findLast((marker) => marker.sha === pr.headRefOid)?.mode === "override";
  if (!overridden && reviews.some((marker) => marker.sha === pr.headRefOid && blocking(marker))) return no("this head was rejected");
  if (checksState(pr.checks) === "red") return no("checks failed");

  const request = liveRequest({ comments: pr.comments, owner, pr, now });
  // Only promotions keep their commits; beta takes squash merges only.
  if (request && pr.baseRefName === "beta" && request.how !== "squash") return no("beta allows squash only");
  const asked = request?.patch === patch ? request : null;
  const pass = automaticPass(pr, reviews, patch);
  if (pass.at !== undefined) return { ok: true, kind: "automatic", approved: true, how: asked?.how ?? "squash", readyAt: Math.min(pass.at, asked?.createdAt ?? Infinity), patch };
  if (!request) return no(pass.reason);
  if (!asked) return no("the change differs from the requested one");
  // `agent-review` is green for "PASS - waits for the owner" too. Only the override on this exact
  // head is the owner's approval; until then the request gives a place and a branch update.
  return { ok: true, kind: "owner", approved: overridden, how: asked.how, readyAt: asked.createdAt, patch };
}

function automaticPass(pr, reviews, patch) {
  const labels = names(pr);
  if ([NEEDS_HUMAN_LABEL, LABELS.blocked, REWORK_LABEL].some((label) => labels.includes(label))) return { reason: "waits for the owner or the worker" };
  if (pr.author?.is_bot) return { reason: "bot author" };
  if (pr.policy.eligible !== true) return { reason: "not eligible for automatic merge" };
  const claude = reviews.filter((marker) => marker.mode === "claude");
  const rejectedHeads = new Set(claude.filter((marker) => marker.verdict !== "PASS").map((marker) => marker.sha));
  const judged = claude.filter((marker) => marker.patch === patch);
  const latest = judged.at(-1);
  if (latest?.verdict !== "PASS" || rejectedHeads.has(latest.sha)) return { reason: "no PASS for this change" };
  return { at: judged.find((marker) => marker.verdict === "PASS").at };
}

// ---------------------------------------------------------------- plan

const emptyState = () => ({ leader: null, since: 0, entries: {} });

/**
 * Pure. `state` comes from the lease: {leader, since, entries: {<pr>: {patch, back, demotions}}}.
 * Returns {state, actions, parked, line}. Actions: disarm, arm, update, label.
 */
export function planBase({ base, now, automation, owner, app, prs = [], state: previous, limits = LIMITS }) {
  const state = structuredClone({ ...emptyState(), ...previous });
  const actions = [];
  const parked = {};
  const mine = prs.filter((pr) => pr.baseRefName === base);
  // Auto-merge that a person switched on is a manual merge. It is reported, never undone.
  const armedHere = (pr) => pr.autoMergeRequest != null && (!app || pr.autoMergeRequest.enabledBy === app);
  const disarm = (pr, reason) => armedHere(pr) && actions.push({ do: "disarm", pr: pr.number, reason });
  const done = (line = []) => ({ state, actions, parked, line, manual: mine.filter((pr) => pr.autoMergeRequest != null && !armedHere(pr)).map((pr) => pr.number) });

  if (automation !== "on") {
    for (const pr of mine) disarm(pr, "automation off");
    return { ...done(), state: { ...state, leader: null, since: 0 } };
  }

  const line = [];
  for (const pr of mine) {
    const ticket = admission(pr, { now, owner });
    const entry = state.entries[pr.number];
    if (!ticket.ok) parked[pr.number] = ticket.reason;
    else if (entry?.patch === ticket.patch && entry.demotions >= limits.maxDemotions) parked[pr.number] = `gave up after ${entry.demotions} tries`;
    else line.push({ pr, ...ticket, at: Math.max(ticket.readyAt, entry?.patch === ticket.patch ? entry.back : 0) });
  }
  const openNumbers = new Set(mine.map((pr) => String(pr.number)));
  for (const number of Object.keys(state.entries)) if (!openNumbers.has(number)) delete state.entries[number];
  line.sort((a, b) => a.at - b.at || a.pr.number - b.pr.number);

  const demote = (item, reason) => {
    const old = state.entries[item.pr.number];
    const demotions = (old?.patch === item.patch ? old.demotions : 0) + 1;
    state.entries[item.pr.number] = { patch: item.patch, back: now, demotions };
    parked[item.pr.number] = reason;
    if (demotions >= limits.maxDemotions) actions.push({ do: "label", pr: item.pr.number, head: item.pr.headRefOid, label: NEEDS_HUMAN_LABEL, reason });
    line.splice(line.indexOf(item), 1);
  };
  const checksRun = (pr) => (pr.checks ?? []).some((check) => check.conclusion === "pending");
  const stuck = (item) => {
    if (now - state.since > limits.tenureMs) return "held the line too long";
    const upToDate = !["BEHIND", "UNKNOWN"].includes(item.pr.mergeStateStatus);
    if (upToDate && checksState(item.pr.checks) === "pending" && !checksRun(item.pr) && now - item.pr.headAt > limits.noCiMs && now - state.since > limits.noCiMs) return "no check runs on this head";
    return null;
  };

  let leader = line.find((item) => item.pr.number === state.leader);
  const why = leader && stuck(leader);
  if (why) {
    demote(leader, why);
    leader = undefined;
  }
  if (!leader) {
    const usable = line.filter((item) => item.pr.mergeStateStatus !== "UNKNOWN");
    const first = usable[0];
    // Work that is already up to date needs no second CI run, so it may go first for a while.
    const ready = first && now - first.at < limits.overtakeMs ? usable.find((item) => item.pr.mergeStateStatus !== "BEHIND" && (checksRun(item.pr) || checksState(item.pr.checks) === "green")) : undefined;
    leader = ready ?? first;
    state.leader = leader?.pr.number ?? null;
    state.since = leader ? now : 0;
  }

  for (const pr of mine) if (pr.number !== leader?.pr.number) disarm(pr, parked[pr.number] ?? "not at the front of the line");
  // A person may use the auto-merge button. Such a pull request in CI is about to move the base,
  // so an update now would be worthless. Waiting for it does not use up the leader's turn.
  const byHand = mine.some((pr) => {
    if (pr.number === leader?.pr.number || pr.autoMergeRequest == null || armedHere(pr) || pr.isDraft || ["BEHIND", "DIRTY", "UNKNOWN"].includes(pr.mergeStateStatus)) return false;
    return checksState(pr.checks) === "pending" ? checksRun(pr) : checksState(pr.checks) === "green" && !pr.agentReview;
  });
  if (leader && byHand && leader.pr.mergeStateStatus === "BEHIND") state.since = now;
  if (leader) {
    const { pr, how, patch, kind, approved } = leader;
    const order = { pr: pr.number, head: pr.headRefOid, patch, how, kind };
    if (pr.mergeStateStatus !== "UNKNOWN") {
      if (!approved) disarm(pr, "waits for the owner's override on this head");
      else if (pr.autoMergeRequest == null) actions.push({ do: "arm", ...order });
      if (pr.mergeStateStatus === "BEHIND" && !byHand) actions.push({ do: "update", ...order });
    }
  } else if (line.length === 0) {
    // Nothing waits to merge: bring one never-reviewed pull request up to date, so that it gets its review.
    const clean = (pr) => !pr.isDraft && !pr.isCrossRepository && !pr.author?.is_bot && !names(pr).some((name) => [HOLD_LABEL, NEEDS_HUMAN_LABEL, REWORK_LABEL, LABELS.blocked].includes(name));
    const unseen = mine.filter((pr) => clean(pr) && (!pr.agentReview || String(pr.agentReview.description ?? "").startsWith("not reviewed:")));
    const busy = unseen.some((pr) => pr.mergeStateStatus !== "BEHIND" && checksRun(pr));
    const next = busy ? undefined : unseen.filter((pr) => pr.mergeStateStatus === "BEHIND").sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number)[0];
    if (next) actions.push({ do: "update", pr: next.number, head: next.headRefOid, kind: "review" });
  }
  return done(line.map((item) => item.pr.number));
}

// ---------------------------------------------------------------- lease and execution

export class LostLease extends Error {}

/**
 * Runs one base. `store`: read(base) -> {id, state} | null, and swap(base, oldId, state) -> new id
 * or null when another writer was faster. `github`: list(base), read(number), and the writes.
 */
export async function runBase({ base, store, github, runKey, settings, clock = Date.now, limits = LIMITS }) {
  const log = [];
  const found = await store.read(base);
  const held = found?.state.lease;
  if (held && held.expiresAt > clock()) return { base, skipped: `the lease belongs to ${held.runKey} until ${new Date(held.expiresAt).toISOString()}`, log };
  const lease = { runKey, generation: (held?.generation ?? 0) + 1, expiresAt: clock() + limits.leaseMs };
  let id = await store.swap(base, found?.id ?? null, { ...emptyState(), ...found?.state, lease });
  if (!id) return { base, skipped: "another writer took the lease", log };

  const assertLease = async () => {
    const current = await store.read(base);
    if (current?.id !== id || lease.expiresAt <= clock()) throw new LostLease(`generation ${lease.generation} of ${base} is no longer valid`);
  };
  const context = () => ({ now: clock(), owner: settings().owner });
  let plan;
  let saved = found?.state ?? emptyState();
  try {
    plan = planBase({ base, prs: await github.list(base), state: saved, limits, now: clock(), ...settings() });
    saved = plan.state;
    // Record the leader before acting on it: a run that dies here is continued, not repeated.
    const next = await store.swap(base, id, { ...saved, lease });
    if (!next) throw new LostLease(`generation ${lease.generation} of ${base} lost its lease while planning`);
    id = next;

    const failed = new Set();
    let halted = false; // a pull request is still armed that should not be: a second one would race with it
    for (const action of plan.actions) {
      if (failed.has(action.pr)) continue;
      if (halted && (action.do === "arm" || action.do === "update")) {
        log.push({ ...action, result: "skipped: another pull request could not be disarmed" });
        continue;
      }
      const fresh = await github.read(action.pr);
      const problem = recheck(action, fresh, base, context(), settings());
      await assertLease(); // last, right before the write
      if (problem) {
        log.push({ ...action, result: `skipped: ${problem}` });
        failed.add(action.pr);
        continue;
      }
      try {
        await github[action.do](action);
        log.push({ ...action, result: "done" });
      } catch (error) {
        log.push({ ...action, result: `failed: ${error.message}` });
        failed.add(action.pr);
        if (action.do === "disarm") halted = true;
        // An armed pull request that could not be updated must not stay armed behind our back.
        const undo = { do: "disarm", pr: action.pr };
        if (action.do === "update" && action.kind !== "review" && !recheck(undo, await github.read(action.pr), base, context(), settings())) {
          await assertLease();
          await github.disarm(undo);
        }
      }
    }
  } catch (error) {
    if (!(error instanceof LostLease)) {
      await store.swap(base, id, { ...saved, lease: { ...lease, expiresAt: 0 } });
      throw error;
    }
    return { base, lost: error.message, plan, log };
  }
  await store.swap(base, id, { ...saved, lease: { ...lease, expiresAt: 0 } });
  return { base, generation: lease.generation, leader: saved.leader, line: plan.line, parked: plan.parked, manual: plan.manual, log };
}

/** Everything a write depends on, read again. Returns the reason not to write, or null. */
export function recheck(action, fresh, base, context, { automation, app }) {
  if (!fresh || fresh.state !== "OPEN") return "not open any more";
  if (action.do === "disarm") {
    if (fresh.autoMergeRequest == null) return "auto-merge is off already";
    return app && fresh.autoMergeRequest.enabledBy !== app ? "a person switched auto-merge on" : null;
  }
  if (automation !== "on") return "automation was switched off";
  if (fresh.baseRefName !== base) return "the base changed";
  if (fresh.headRefOid !== action.head) return "the head changed";
  if (action.do === "label") return null;
  if (action.kind === "review") return fresh.isDraft || names(fresh).includes(HOLD_LABEL) ? "held or a draft now" : null;
  const ticket = admission(fresh, context);
  if (!ticket.ok) return ticket.reason;
  if (action.do === "arm" && !ticket.approved) return "no approval for this head";
  return ticket.patch === action.patch && ticket.kind === action.kind && ticket.how === action.how ? null : "the admission changed";
}

// ---------------------------------------------------------------- GitHub

function gh(args, { token = process.env.GH_TOKEN, input } = {}) {
  return execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 1 << 28, env: { ...process.env, GH_TOKEN: token }, stdio: ["pipe", "pipe", "pipe"] });
}
/** Every node of a GraphQL list. fetchPage(cursor or null) returns {nodes, pageInfo}. */
export function allPages(fetchPage, { backward = false } = {}) {
  let nodes = [];
  for (let cursor = null; ; ) {
    const { nodes: found, pageInfo } = fetchPage(cursor);
    nodes = backward ? [...found, ...nodes] : [...nodes, ...found];
    if (!(backward ? pageInfo.hasPreviousPage : pageInfo.hasNextPage)) return nodes;
    const next = backward ? pageInfo.startCursor : pageInfo.endCursor;
    if (!next || next === cursor) throw new Error("GitHub returned the same page twice");
    cursor = next;
  }
}

const COMMENTS = "pageInfo { hasPreviousPage startCursor } nodes { createdAt body author { __typename login } }";
const nodeFields = (comments) => `number state createdAt isDraft isCrossRepository mergeStateStatus headRefOid baseRefName
  author { __typename login } autoMergeRequest { enabledBy { __typename login } } labels(first: 50) { nodes { name } }
  comments(last: ${comments}) { ${COMMENTS} }
  commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes {
    __typename ... on CheckRun { name conclusion startedAt } ... on StatusContext { context state description }
  } } } } } }`;
const login = (actor) => (actor ? (actor.__typename === "Bot" ? `${actor.login}[bot]` : actor.login) : null);

/** One GraphQL pull request in the shape that planBase reads. */
export function fromGraphql(pr) {
  const commit = pr.commits.nodes[0]?.commit;
  const contexts = commit?.statusCheckRollup?.contexts;
  // A list that is cut off or belongs to another head proves nothing: no checks, so nothing counts as green.
  const whole = commit?.oid === pr.headRefOid && !contexts?.pageInfo.hasNextPage;
  const nodes = whole ? (contexts?.nodes ?? []) : [];
  const status = nodes.find((node) => node.__typename === "StatusContext" && node.context === "agent-review");
  return {
    number: pr.number, state: pr.state, createdAt: pr.createdAt, isDraft: pr.isDraft, isCrossRepository: pr.isCrossRepository,
    mergeStateStatus: pr.mergeStateStatus, headRefOid: pr.headRefOid, baseRefName: pr.baseRefName, labels: pr.labels.nodes,
    author: { login: login(pr.author), is_bot: pr.author?.__typename === "Bot" },
    autoMergeRequest: pr.autoMergeRequest ? { enabledBy: login(pr.autoMergeRequest.enabledBy) } : null,
    checks: nodes.filter((node) => node.__typename === "CheckRun")
      .sort((x, y) => Date.parse(x.startedAt ?? 0) - Date.parse(y.startedAt ?? 0))
      .map((node) => ({ name: node.name, conclusion: node.conclusion ? node.conclusion.toLowerCase() : "pending" })),
    comments: pr.comments.nodes.filter((node) => node.body.includes("<!-- t3-")).map((node) => ({ author: login(node.author), createdAt: node.createdAt, body: node.body })),
    headAt: Date.parse(commit?.committedDate ?? 0),
    agentReview: status ? { state: status.state.toLowerCase(), description: status.description ?? "" } : null,
  };
}

export function githubPort({ repo, dial, sink = null, page = { prs: 50, comments: 100 } }) {
  const NODE = nodeFields(page.comments);
  const write = process.env.APP_TOKEN;
  const act = (what, args) => (sink ? void sink.push({ what, args }) : void gh(args, { token: write }));
  const [owner, name] = repo.split("/");
  const query = (body, fields) => {
    const answer = JSON.parse(gh(["api", "graphql", "-f", `query=${body}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...fields]));
    if (answer.errors) throw new Error(answer.errors[0].message);
    return answer.data.repository;
  };
  // The reviewer posts nothing new when it carries a PASS forward, so an old PASS must be found.
  const complete = (pr) => {
    const older = (cursor) => query(`query($owner: String!, $name: String!, $number: Int!, $cursor: String!) { repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { comments(last: ${page.comments}, before: $cursor) { ${COMMENTS} } } } }`, ["-F", `number=${pr.number}`, "-f", `cursor=${cursor}`]).pullRequest.comments;
    return fromGraphql({ ...pr, comments: { nodes: allPages((cursor) => (cursor === null ? pr.comments : older(cursor)), { backward: true }) } });
  };
  const fetchRefs = (base, prs) => execFileSync("git", ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`, ...prs.map((pr) => `+refs/pull/${pr.number}/head:refs/remotes/pull/${pr.number}/head`)], { stdio: "pipe" });
  const withPolicy = (pr) => {
    try {
      const mergeBase = execFileSync("git", ["merge-base", `origin/${pr.baseRefName}`, pr.headRefOid], { encoding: "utf8", stdio: "pipe" }).trim();
      const script = fileURLToPath(new URL("./agent-merge-policy.mjs", import.meta.url));
      return { ...pr, policy: JSON.parse(execFileSync(process.execPath, [script, "classify", "--base", mergeBase, "--head", pr.headRefOid, "--dial", String(dial)], { encoding: "utf8", maxBuffer: 1 << 28, stdio: "pipe" })) };
    } catch {
      return { ...pr, policy: null }; // the change could not be read: parked
    }
  };
  return {
    list: async (base) => {
      const prs = allPages((cursor) => query(`query($owner: String!, $name: String!, $base: String!, $cursor: String) { repository(owner: $owner, name: $name) {
        pullRequests(states: OPEN, baseRefName: $base, first: ${page.prs}, after: $cursor, orderBy: { field: CREATED_AT, direction: ASC }) { pageInfo { hasNextPage endCursor } nodes { ${NODE} } } } }`,
        ["-f", `base=${base}`, ...(cursor === null ? [] : ["-f", `cursor=${cursor}`])]).pullRequests).map(complete);
      fetchRefs(base, prs);
      return prs.map(withPolicy);
    },
    read: async (number) => {
      const pr = complete(query(`query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${NODE} } } }`, ["-F", `number=${number}`]).pullRequest);
      fetchRefs(pr.baseRefName, [pr]);
      return withPolicy(pr);
    },
    disarm: async ({ pr }) => act("disarm", ["pr", "merge", String(pr), "--repo", repo, "--disable-auto"]),
    update: async ({ pr, head }) => act("update", ["api", "-X", "PUT", `repos/${repo}/pulls/${pr}/update-branch`, "-f", `expected_head_sha=${head}`]),
    label: async ({ pr, label }) => act("label", ["api", "-X", "POST", `repos/${repo}/issues/${pr}/labels`, "-f", `labels[]=${label}`]),
    arm: async ({ pr, head, how }) => {
      const args = ["pr", "merge", String(pr), "--repo", repo, `--${how}`, "--match-head-commit", head];
      try {
        act("arm", [...args, "--auto"]);
      } catch (error) {
        // GitHub refuses auto-merge when nothing is left to wait for. Its own rules still decide this merge.
        if (!/clean status/i.test(String(error.stderr ?? error.message))) throw error;
        act("merge", args);
      }
    },
  };
}

/** The lease as a commit chain. A non-forced ref update succeeds only for a descendant of the current lease. */
export function githubStore({ repo }) {
  const token = process.env.APP_TOKEN;
  const ref = (base) => `t3/merge-queue/${base}`;
  const absent = (error) => /HTTP 404|Not Found/.test(String(error.stderr ?? error.message));
  const refused = (error) => /HTTP 422|Reference already exists|fast.forward/i.test(String(error.stderr ?? error.message));
  const post = (method, route, body) => JSON.parse(gh(["api", "-X", method, `repos/${repo}/${route}`, "--input", "-"], { token, input: JSON.stringify(body) }));
  return {
    async read(base) {
      let id;
      try {
        id = JSON.parse(gh(["api", `repos/${repo}/git/ref/${ref(base)}`])).object.sha;
      } catch (error) {
        if (absent(error)) return null;
        throw error;
      }
      return { id, state: JSON.parse(JSON.parse(gh(["api", `repos/${repo}/git/commits/${id}`])).message) };
    },
    async swap(base, oldId, state) {
      // Never the tree of a branch: it holds workflow files, and the factory app may not write those.
      const tree = oldId
        ? JSON.parse(gh(["api", `repos/${repo}/git/commits/${oldId}`])).tree.sha
        : post("POST", "git/trees", { tree: [{ path: "README", mode: "100644", type: "blob", content: "State of the merge line. Written by scripts/agent-merge-queue.mjs; the state is in the commit message.\n" }] }).sha;
      const { sha } = post("POST", "git/commits", { message: JSON.stringify(state), tree, parents: oldId ? [oldId] : [] });
      try {
        if (oldId) post("PATCH", `git/refs/${ref(base)}`, { sha, force: false });
        else post("POST", "git/refs", { ref: `refs/${ref(base)}`, sha });
      } catch (error) {
        if (refused(error)) return null;
        throw error;
      }
      return sha;
    },
  };
}

/** A lease that exists only in this process, for --dry-run. */
export function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  let counter = 0;
  return {
    read: async (base) => structuredClone(data.get(base) ?? null),
    swap: async (base, oldId, state) => {
      if ((data.get(base)?.id ?? null) !== oldId) return null;
      const id = `m${(counter += 1)}`;
      data.set(base, { id, state: structuredClone(state) });
      return id;
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const all = (name) => args.flatMap((arg, index) => (arg === name ? [args[index + 1]] : []));
  const [repo] = all("--repo");
  const bases = all("--base").length > 0 ? all("--base") : [...GATED_BASES];
  const dry = args.includes("--dry-run");
  if (!repo || bases.some((base) => !GATED_BASES.includes(base)) || (!dry && (!process.env.APP_TOKEN || !process.env.RUN_KEY))) {
    console.error("usage: node scripts/agent-merge-queue.mjs --repo <owner/name> [--base beta|develop]... [--dry-run]; a real run needs APP_TOKEN and RUN_KEY");
    process.exit(2);
  }
  const sink = dry ? [] : null;
  const settings = () => ({ automation: process.env.AUTOMATION ?? "off", owner: process.env.OWNER || repo.split("/")[0], app: process.env.FACTORY_APP || null });
  let failed = false;
  for (const base of bases) {
    try {
      const store = dry ? memoryStore() : githubStore({ repo });
      const result = await runBase({ base, store, github: githubPort({ repo, dial: process.env.DIAL ?? "0", sink }), runKey: process.env.RUN_KEY ?? "dry-run", settings });
      console.log(JSON.stringify(dry ? { ...result, dryRun: true } : result, null, 1));
      failed ||= result.log.some((entry) => entry.result.startsWith("failed"));
    } catch (error) {
      failed = true; // one base in trouble does not stop the other
      console.error(`${base}: ${error.message}`);
    }
  }
  if (dry) console.log(JSON.stringify({ wouldWrite: sink }, null, 1));
  process.exit(failed ? 1 : 0);
}
