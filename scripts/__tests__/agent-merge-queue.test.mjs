import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LIMITS, admission, allPages, fromGraphql, githubStore, liveRequest, memoryStore, planBase, recheck, runBase } from "../agent-merge-queue.mjs";

const T0 = Date.parse("2027-01-01T12:00:00Z");
const MIN = 60_000;
const OWNER = "the-owner";
const APP = "factory[bot]";
const BOT = "github-actions[bot]";
const iso = (ms) => new Date(ms).toISOString();
const sha = (n, rev = 0) => `${n}`.padStart(8, "0") + `${rev}`.padStart(32, "0");
const patchOf = (n, rev = 0) => `${n}`.padStart(8, "a") + `${rev}`.padStart(32, "b");
const CI = ["unit", "build", "build-image", "server-tests"];
const checks = (conclusion) => CI.map((name) => ({ name, conclusion }));
const review = (n, { verdict = "PASS", rev = 0, patch = patchOf(n), at = T0 - 60 * MIN, mode = "claude", author = BOT } = {}) => ({
  author, createdAt: iso(at), body: `text\n<!-- t3-agent-review v1 sha=${sha(n, rev)} patch=${patch} verdict=${verdict} mode=${mode} date=2027-01-01 -->`,
});
const request = (n, { action = "queue", base = "beta", patch = patchOf(n), how = "squash", at = T0 - 30 * MIN, expires = T0 + 600 * MIN, author = OWNER } = {}) => ({
  author, createdAt: iso(at), body: `Queue this.\n<!-- t3-merge-request v1 action=${action} base=${base} pr=${n} head=${sha(n)} patch=${patch} how=${how} expires=${iso(expires)} -->`,
});
const pr = (number, extra = {}) => ({
  number, state: "OPEN", createdAt: iso(T0 - 300 * MIN + number), isDraft: false, isCrossRepository: false, author: { login: OWNER, is_bot: false },
  baseRefName: "beta", mergeStateStatus: "BEHIND", autoMergeRequest: null, headRefOid: sha(number), headAt: T0 - 60 * MIN, labels: [{ name: "ready-to-merge" }],
  checks: checks("success"), comments: [review(number)], agentReview: { state: "success", description: "PASS" }, policy: { patchId: patchOf(number), eligible: true }, ...extra,
});
const ownerPr = (number, extra = {}) => pr(number, { labels: [{ name: "needs-human" }], policy: { patchId: patchOf(number), eligible: false }, comments: [review(number, { verdict: "PASS" }), request(number)], ...extra });
const plan = (prs, extra = {}) => planBase({ base: "beta", now: T0, automation: "on", owner: OWNER, app: APP, prs, ...extra });
const writes = (result) => result.actions.map((action) => `${action.do} ${action.pr}`);
const admit = (item, now = T0) => admission(item, { now, owner: OWNER });

// ---------------------------------------------------------------- admission

test("admission: a reviewed, eligible change waits since its first PASS, also after a base refresh", () => {
  const refreshed = pr(1, { headRefOid: sha(1, 5), comments: [review(1, { at: T0 - 90 * MIN }), review(1, { rev: 5, at: T0 - MIN })] });
  assert.deepEqual(admit(refreshed), { ok: true, kind: "automatic", approved: true, how: "squash", readyAt: T0 - 90 * MIN, patch: patchOf(1) });
});

test("admission: drafts, forks, holds, conflicts, failures and missing approvals are parked", () => {
  for (const [extra, reason] of [
    [{ isDraft: true }, /draft/], [{ isCrossRepository: true }, /fork/], [{ labels: [{ name: "factory-hold" }] }, /held/], [{ mergeStateStatus: "DIRTY" }, /conflict/],
    [{ checks: checks("failure") }, /checks failed/], [{ labels: [{ name: "needs-human" }] }, /owner/], [{ labels: [{ name: "agent-rework" }] }, /worker/],
    [{ comments: [] }, /no PASS/], [{ policy: { patchId: patchOf(1), eligible: false } }, /not eligible/], [{ policy: null }, /could not be read/],
    [{ policy: { patchId: patchOf(1, 9), eligible: true } }, /no PASS/], [{ author: { login: "x", is_bot: true } }, /bot/], [{ state: "MERGED" }, /not open/],
    [{ comments: [review(1, { verdict: "FAIL" })] }, /rejected/], [{ comments: [review(1, { verdict: "FAIL" }), review(1)] }, /rejected/],
    [{ comments: [review(1, { author: "someone" })] }, /no PASS/],
  ]) {
    const ticket = admit(pr(1, extra));
    assert.equal(ticket.ok, false, JSON.stringify(extra));
    assert.match(ticket.reason, reason);
  }
});

test("a request gives a place in the line only to the owner's exact change", () => {
  assert.equal(admit(ownerPr(1)).kind, "owner");
  const comments = (...list) => ownerPr(1, { comments: list });
  assert.match(admit(comments(request(1, { author: "someone" }))).reason, /waits for the owner/);
  assert.match(admit(comments(request(1, { author: BOT }))).reason, /waits for the owner/);
  assert.match(admit(comments(request(2))).reason, /waits for the owner/);
  assert.match(admit(comments(request(1, { expires: T0 - 1 }))).reason, /waits for the owner/);
  assert.match(admit(comments(request(1), request(1, { action: "withdraw" }))).reason, /waits for the owner/);
  assert.match(admit(ownerPr(1, { policy: { patchId: patchOf(1, 7), eligible: false } })).reason, /differs/);
  assert.match(admit(comments(request(1, { how: "merge" }))).reason, /squash only/);
  // It never lifts a hold, and it never overrules a rejection of this head.
  assert.match(admit(ownerPr(1, { labels: [{ name: "factory-hold" }] })).reason, /held/);
  assert.match(admit(comments(review(1, { verdict: "FAIL" }), request(1))).reason, /rejected/);
  // The owner's own override of this head, made after reading the review, does.
  assert.equal(admit(comments(review(1, { verdict: "FAIL" }), request(1), review(1, { verdict: "NONE", mode: "override" }))).ok, true);
  assert.match(admit(comments(request(1), review(1, { verdict: "NONE", mode: "override" }), review(1, { verdict: "FAIL" }))).reason, /rejected/);
  // A marker quoted inside a comment is text.
  const quoted = request(1);
  assert.equal(liveRequest({ comments: [{ ...quoted, body: `${quoted.body}\nis what I saw` }], owner: OWNER, pr: pr(1), now: T0 }), null);
});

test("a request is never an approval: auto-merge needs the owner's override on the exact head", () => {
  const override = review(1, { verdict: "NONE", mode: "override", at: T0 - MIN });
  // The required check is already green here: "PASS - waits for the owner".
  const ready = { mergeStateStatus: "BLOCKED", agentReview: { state: "success", description: "PASS - waits for the owner: x" } };
  const at = (extra) => plan([ownerPr(1, { ...ready, ...extra })]);
  assert.deepEqual(writes(at({})), []);
  assert.deepEqual(writes(at({ autoMergeRequest: { enabledBy: APP } })), ["disarm 1"]);
  assert.deepEqual(writes(at({ comments: [request(1), override] })), ["arm 1"]);
  assert.deepEqual(writes(at({ headRefOid: sha(1, 2), comments: [request(1), override] })), [], "an override of an older head");
  const action = { do: "arm", pr: 1, head: sha(1), patch: patchOf(1), how: "squash", kind: "owner" };
  assert.match(recheck(action, ownerPr(1, ready), "beta", { now: T0, owner: OWNER }, { automation: "on" }), /no approval/);
  // Work that may merge by itself does not lose that when the owner asks for it as well.
  assert.equal(admit(pr(1, { comments: [review(1), request(1)] })).kind, "automatic");
});

// ---------------------------------------------------------------- plan

test("duplicate #403 requests yield one place and one update", () => {
  const twice = ownerPr(403, { comments: [request(403, { at: T0 - 40 * MIN }), request(403, { at: T0 - 5 * MIN })] });
  const result = plan([twice]);
  assert.deepEqual(writes(result), ["update 403"]);
  assert.deepEqual(result.line, [403]);
  assert.equal(admit(twice).readyAt, T0 - 40 * MIN);
});

test("of many waiting pull requests only the one that waited longest is updated; others lose auto-merge", () => {
  const armed = { autoMergeRequest: { enabledBy: APP } };
  const prs = [3, 1, 2].map((n) => pr(n, { ...armed, comments: [review(n, { at: T0 - (40 - n) * MIN })] }));
  const result = plan([...prs, ownerPr(4, { comments: [request(4, { at: T0 - 50 * MIN })] })]);
  assert.deepEqual(result.line, [4, 1, 2, 3]);
  assert.deepEqual(writes(result).sort(), ["disarm 1", "disarm 2", "disarm 3", "update 4"]);
  assert.equal(result.state.leader, 4);
});

test("the leader keeps the line while it is in CI, and nothing else is refreshed", () => {
  const leader = pr(2, { autoMergeRequest: { enabledBy: APP }, mergeStateStatus: "BLOCKED", checks: checks("pending"), agentReview: null });
  const result = plan([pr(1), leader], { state: { leader: 2, since: T0 - 10 * MIN, entries: {} } });
  assert.deepEqual(writes(result), []);
  assert.equal(result.state.since, T0 - 10 * MIN);
});

test("a manual merge moves the base: the leader is updated again and stays first", () => {
  const leader = pr(2, { autoMergeRequest: { enabledBy: APP }, comments: [review(2, { at: T0 - MIN })] });
  assert.deepEqual(writes(plan([pr(1), leader], { state: { leader: 2, since: T0 - 10 * MIN, entries: {} } })), ["update 2"]);
});

test("an UNKNOWN leader is not touched, and an UNKNOWN candidate is not chosen", () => {
  const unknown = { mergeStateStatus: "UNKNOWN" };
  assert.deepEqual(writes(plan([pr(1, unknown), pr(2)], { state: { leader: 1, since: T0 - MIN, entries: {} } })), []);
  assert.equal(plan([pr(1, unknown), pr(2)]).state.leader, 2);
  assert.equal(plan([pr(1, unknown)]).state.leader, null);
});

test("a leader that fails, conflicts, gets a hold or whose change differs gives up the line", () => {
  const armed = { autoMergeRequest: { enabledBy: APP } };
  for (const extra of [{ checks: checks("failure") }, { mergeStateStatus: "DIRTY" }, { labels: [{ name: "factory-hold" }] }, { policy: { patchId: patchOf(1, 3), eligible: true } }, { isDraft: true }]) {
    const result = plan([pr(1, { ...armed, ...extra }), pr(2)], { state: { leader: 1, since: T0 - MIN, entries: {} } });
    assert.deepEqual(writes(result), ["disarm 1", "arm 2", "update 2"], JSON.stringify(extra));
  }
});

test("a leader without any running check, or one that holds too long, goes to the end; after three times the owner is asked", () => {
  const idle = (extra) => pr(1, { mergeStateStatus: "BLOCKED", checks: [], ...extra });
  const held = (minutes, entries = {}) => ({ state: { leader: 1, since: T0 - minutes * MIN, entries } });
  assert.equal(plan([idle(), pr(2)], held(5)).state.leader, 1, "a new head gets time to start CI");
  const late = plan([idle(), pr(2)], held(20));
  assert.equal(late.state.leader, 2);
  assert.deepEqual(late.state.entries[1], { patch: patchOf(1), back: T0, demotions: 1 });
  assert.equal(plan([idle({ checks: checks("pending") }), pr(2)], held(20)).state.leader, 1, "CI runs");
  assert.equal(plan([idle({ checks: checks("success") }), pr(2)], held(95)).state.leader, 2, "green but the review never came");
  const last = plan([idle(), pr(2)], held(20, { 1: { patch: patchOf(1), back: 0, demotions: 2 } }));
  assert.deepEqual(writes(last), ["label 1", "arm 2", "update 2"]);
  const out = plan([idle()], { state: { leader: null, since: 0, entries: { 1: { patch: patchOf(1), back: 0, demotions: 3 } } } });
  assert.match(out.parked[1], /gave up/);
  assert.equal(plan([pr(1)], { state: { leader: null, since: 0, entries: { 1: { patch: "old", back: T0, demotions: 3 } } } }).state.leader, 1, "a new change starts again");
});

test("up-to-date work may go first, but not past someone who waited an hour", () => {
  const ready = pr(9, { mergeStateStatus: "BLOCKED", checks: checks("pending"), comments: [review(9, { at: T0 - MIN })] });
  assert.equal(plan([pr(1, { comments: [review(1, { at: T0 - 30 * MIN })] }), ready]).state.leader, 9);
  assert.equal(plan([pr(1, { comments: [review(1, { at: T0 - 61 * MIN })] }), ready]).state.leader, 1);
});

test("beta and develop are planned apart", () => {
  const prs = [pr(1), pr(2, { baseRefName: "develop" })];
  assert.deepEqual(writes(plan(prs)), ["arm 1", "update 1"]);
  assert.deepEqual(writes(plan(prs, { base: "develop" })), ["arm 2", "update 2"]);
});

test("the kill switch only switches the factory's auto-merge off; a person's auto-merge is reported, not undone", () => {
  const prs = [pr(1, { autoMergeRequest: { enabledBy: APP } }), pr(2, { autoMergeRequest: { enabledBy: OWNER } }), ownerPr(3)];
  assert.deepEqual(writes(plan(prs, { automation: "off" })), ["disarm 1"]);
  const on = plan(prs, { state: { leader: 1, since: T0, entries: {} } });
  assert.deepEqual(on.manual, [2]);
  assert.ok(!writes(on).includes("disarm 2"));
});

test("the line waits for a pull request that a person armed and that is in CI", () => {
  const byHand = (extra) => pr(9, { autoMergeRequest: { enabledBy: OWNER }, labels: [{ name: "needs-human" }], mergeStateStatus: "BLOCKED", checks: checks("pending"), agentReview: null, comments: [], ...extra });
  const waiting = plan([pr(1), byHand()], { state: { leader: 1, since: T0 - 80 * MIN, entries: {} } });
  assert.deepEqual([writes(waiting), waiting.state.leader, waiting.state.since], [["arm 1"], 1, T0], "the wait does not use up the turn");
  assert.deepEqual(writes(plan([pr(1), byHand({ checks: checks("success") })])), ["arm 1"], "green, the review is still to come");
  // It holds nobody when it will not merge by itself.
  for (const extra of [{ mergeStateStatus: "BEHIND" }, { checks: checks("failure") }, { checks: [] }, { isDraft: true }, { checks: checks("success"), agentReview: { state: "failure", description: "FAIL" } }, { baseRefName: "develop" }]) {
    assert.deepEqual(writes(plan([pr(1), byHand(extra)])), ["arm 1", "update 1"], JSON.stringify(extra));
  }
});

test("the fallback review refresh runs only when nobody waits to merge, one at a time", () => {
  const unseen = (n, extra) => pr(n, { comments: [], labels: [], agentReview: null, ...extra });
  assert.deepEqual(writes(plan([unseen(5), unseen(6)])), ["update 5"]);
  assert.deepEqual(writes(plan([unseen(5), pr(1)])), ["arm 1", "update 1"]);
  assert.deepEqual(writes(plan([unseen(5, { mergeStateStatus: "BLOCKED", checks: checks("pending") }), unseen(6)])), []);
  assert.deepEqual(writes(plan([unseen(5), pr(1, { mergeStateStatus: "UNKNOWN" })])), [], "somebody waits");
});

// ---------------------------------------------------------------- a small GitHub

function world(prs) {
  const repo = new Map(prs.map((item) => [item.number, structuredClone(item)]));
  const trace = [];
  const copy = (item) => structuredClone(item);
  const must = (item, head) => { if (item.headRefOid !== head) throw new Error("expected head sha didn't match"); };
  const api = {
    list: async (base) => [...repo.values()].filter((item) => item.state === "OPEN" && item.baseRefName === base).map(copy),
    read: async (number) => copy(repo.get(number)),
    disarm: async ({ pr: n }) => { trace.push(`disarm ${n}`); repo.get(n).autoMergeRequest = null; },
    label: async ({ pr: n, label }) => { trace.push(`label ${n}`); repo.get(n).labels.push({ name: label }); },
    arm: async ({ pr: n, head }) => { must(repo.get(n), head); trace.push(`arm ${n}`); repo.get(n).autoMergeRequest = { enabledBy: APP }; },
    update: async ({ pr: n, head }) => {
      const item = repo.get(n);
      must(item, head);
      trace.push(`update ${n}`);
      item.rev = (item.rev ?? 0) + 1;
      Object.assign(item, { headRefOid: sha(n, item.rev), headAt: T0, mergeStateStatus: "BLOCKED", checks: checks("pending"), agentReview: null });
    },
  };
  // CI and the independent check pass on the current head; GitHub merges what is armed and up to date.
  const finish = (n) => {
    const item = repo.get(n);
    item.checks = checks("success");
    assert.ok(item.autoMergeRequest && item.mergeStateStatus === "BLOCKED", `#${n} merges only when armed and up to date`);
    item.state = "MERGED";
    trace.push(`MERGED ${n}`);
    for (const other of repo.values()) if (other.state === "OPEN" && other.baseRefName === item.baseRefName) other.mergeStateStatus = "BEHIND";
  };
  return { api, trace, repo, finish };
}
const settings = () => ({ automation: "on", owner: OWNER, app: APP });
const go = (github, store, extra = {}) => runBase({ base: "beta", store, github, runKey: "run-1", settings, clock: () => T0, ...extra });

test("a backlog drains one by one: one CI run per merge, no useless refresh", async () => {
  const numbers = [407, 408, 412, 417, 418, 419, 421, 425];
  const github = world(numbers.map((n) => pr(n, { autoMergeRequest: { enabledBy: APP }, comments: [review(n, { at: T0 - (500 - n) * MIN })] })));
  const store = memoryStore();
  for (let i = 0; i < numbers.length; i += 1) {
    const { leader } = await go(github.api, store);
    await go(github.api, store); // a second event in between changes nothing
    github.finish(leader);
  }
  assert.equal(github.trace.filter((entry) => entry.startsWith("update")).length, numbers.length);
  assert.deepEqual(github.trace.filter((entry) => entry.startsWith("MERGED")).map((entry) => Number(entry.split(" ")[1])), numbers);
});

test("two writers at the same moment: one acts, the other does nothing", async () => {
  const github = world([pr(1), pr(2)]);
  const store = memoryStore();
  const results = await Promise.all([go(github.api, store, { runKey: "a" }), go(github.api, store, { runKey: "b" })]);
  assert.equal(results.filter((result) => result.skipped).length, 1);
  assert.deepEqual(github.trace, ["arm 1", "update 1"]);
});

test("a crash after the leader was recorded is continued with the same leader once the lease ends", async () => {
  const github = world([pr(1, { comments: [review(1, { at: T0 - 20 * MIN })] }), pr(2, { comments: [review(2, { at: T0 - 10 * MIN })] })]);
  const store = memoryStore();
  const crash = { ...github.api, update: async () => { await new Promise(() => {}); } };
  void go(crash, store, { runKey: "crashed" });
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(github.trace, ["arm 1"]);
  assert.match((await go(github.api, store)).skipped, /belongs to crashed/);
  const later = await go(github.api, store, { clock: () => T0 + LIMITS.leaseMs + 1 });
  assert.equal(later.generation, 2);
  assert.deepEqual(github.trace, ["arm 1", "update 1"]);
});

test("a stale writer that wakes up after its lease was taken over writes nothing", async () => {
  const github = world([pr(1), pr(2)]);
  const store = memoryStore();
  let wake;
  const asleep = new Promise((done) => { wake = done; });
  const slow = { ...github.api, list: async (base) => { const found = await github.api.list(base); await asleep; return found; } };
  const old = go(slow, store, { runKey: "old" });
  await new Promise((done) => setTimeout(done, 10));
  await go(github.api, store, { runKey: "new", clock: () => T0 + LIMITS.leaseMs + 1 });
  const before = [...github.trace];
  wake();
  assert.match((await old).lost, /lost its lease/);
  assert.deepEqual(github.trace, before);
});

test("the lease is checked before every write, not only once", async () => {
  const github = world([pr(1)]);
  const store = memoryStore();
  const arm = async (action) => { await github.api.arm(action); const now = await store.read("beta"); await store.swap("beta", now.id, now.state); };
  const result = await go({ ...github.api, arm }, store);
  assert.match(result.lost, /no longer valid/);
  assert.deepEqual(github.trace, ["arm 1"]);
});

test("what changed between the plan and the write stops the write", async () => {
  for (const change of [{ headRefOid: sha(1, 9) }, { labels: [{ name: "factory-hold" }] }, { baseRefName: "develop" }, { state: "MERGED" }, { policy: { patchId: patchOf(1, 4), eligible: true } }, { comments: [review(1), review(1, { verdict: "FAIL" })] }]) {
    const github = world([pr(1)]);
    const result = await go({ ...github.api, read: async () => ({ ...pr(1), ...change }) }, memoryStore());
    assert.deepEqual(github.trace, [], JSON.stringify(change));
    assert.match(result.log[0].result, /skipped/);
  }
  const action = { do: "arm", pr: 1, head: sha(1), patch: patchOf(1), how: "squash", kind: "automatic" };
  assert.match(recheck(action, pr(1), "beta", { now: T0, owner: OWNER }, { automation: "off" }), /switched off/);
});

test("a refused update leaves nothing armed, and the next run tries again", async () => {
  const github = world([pr(1)]);
  const store = memoryStore();
  const result = await go({ ...github.api, update: async () => { throw new Error("502"); } }, store);
  assert.match(result.log.at(-1).result, /failed: 502/);
  assert.deepEqual(github.trace, ["arm 1", "disarm 1"]);
  await go(github.api, store);
  assert.deepEqual(github.trace.slice(2), ["arm 1", "update 1"]);
});

test("a refused disarm stops the next leader: two armed pull requests would race", async () => {
  const github = world([pr(1), pr(2, { autoMergeRequest: { enabledBy: APP }, comments: [review(2, { at: T0 - 5 * MIN })] })]);
  const store = memoryStore();
  const result = await go({ ...github.api, disarm: async () => { throw new Error("502"); } }, store);
  assert.deepEqual(result.log.map((entry) => [entry.do, entry.pr, entry.result.split(":")[0]]), [["disarm", 2, "failed"], ["arm", 1, "skipped"], ["update", 1, "skipped"]]);
  assert.deepEqual(github.trace, []);
  await go(github.api, store);
  assert.deepEqual(github.trace, ["disarm 2", "arm 1", "update 1"]);
});

test("auto-merge that a person took over after the plan stays on", async () => {
  const mine = pr(2, { autoMergeRequest: { enabledBy: APP }, comments: [review(2, { at: T0 - 5 * MIN })] });
  for (const now of [{ enabledBy: OWNER }, null]) {
    const github = world([pr(1), mine]);
    const read = async (number) => (number === 2 ? { ...mine, autoMergeRequest: now } : github.api.read(number));
    await go({ ...github.api, read }, memoryStore());
    assert.deepEqual(github.trace, ["arm 1", "update 1"], JSON.stringify(now));
  }
  // The same after a refused update of a leader that a person armed.
  const github = world([pr(1, { autoMergeRequest: { enabledBy: OWNER } })]);
  await go({ ...github.api, update: async () => { throw new Error("502"); } }, memoryStore());
  assert.deepEqual(github.trace, []);
});

test("long lists are read to the end, in order, forward and backward", () => {
  const page = (size, backward) => (cursor) => {
    const all = [1, 2, 3, 4, 5];
    const at = cursor === null ? (backward ? all.length : 0) : Number(cursor);
    const from = backward ? Math.max(0, at - size) : at;
    const nodes = all.slice(from, backward ? at : at + size);
    return { nodes, pageInfo: backward ? { hasPreviousPage: from > 0, startCursor: `${from}` } : { hasNextPage: at + size < all.length, endCursor: `${at + size}` } };
  };
  for (const size of [1, 2, 5, 9]) for (const backward of [false, true]) assert.deepEqual(allPages(page(size, backward), { backward }), [1, 2, 3, 4, 5], `${size} ${backward}`);
  assert.throws(() => allPages(() => ({ nodes: [1], pageInfo: { hasNextPage: true, endCursor: "same" } })), /same page/);
});

test("an error while reading GitHub releases the lease and keeps the state", async () => {
  const store = memoryStore({ beta: { id: "x", state: { leader: 7, since: 5, entries: {} } } });
  await assert.rejects(go({ ...world([]).api, list: async () => { throw new Error("rate limit"); } }, store), /rate limit/);
  const { state } = await store.read("beta");
  assert.deepEqual([state.leader, state.lease.expiresAt], [7, 0]);
});

test("the lease rule holds in real git: of two commits on the same lease, the ref accepts one", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lease-"));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input: "" }).trim();
  try {
    git("init", "-q", "--bare");
    const tree = git("mktree");
    const commit = (message, ...parents) => git("commit-tree", tree, "-m", message, ...parents.flatMap((parent) => ["-p", parent]));
    const ref = "refs/t3/merge-queue/beta";
    const first = commit("generation 1");
    git("push", "-q", dir, `${first}:${ref}`);
    const a = commit("generation 2 by a", first);
    const b = commit("generation 2 by b", first);
    git("push", "-q", dir, `${a}:${ref}`);
    assert.throws(() => git("push", "-q", dir, `${b}:${ref}`), /rejected|non-fast-forward/);
    assert.equal(git("rev-parse", ref), a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the lease on GitHub holds no repository files, grows one chain, and loses cleanly", async () => {
  // The factory app may not write workflow files, so a lease commit must not carry the tree of beta.
  const dir = mkdtempSync(path.join(os.tmpdir(), "lease-"));
  const log = path.join(dir, "calls.jsonl");
  writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : "GET";
const route = args.find((arg) => arg.startsWith("repos/")).replace("repos/o/r/", "");
const body = args.includes("--input") ? JSON.parse(fs.readFileSync(0, "utf8")) : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, route, body }) + "\\n");
const calls = fs.readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").map((line) => JSON.parse(line));
const fail = (text) => { console.error(text); process.exit(1); };
if (route === "git/trees") console.log(JSON.stringify({ sha: "leasetree" }));
else if (route === "git/commits") console.log(JSON.stringify({ sha: "c" + calls.filter((call) => call.route === "git/commits").length }));
else if (route.startsWith("git/commits/")) console.log(JSON.stringify({ tree: { sha: "leasetree" }, message: "{}" }));
else if (method === "GET") fail("gh: Not Found (HTTP 404)");
else if (body.sha === "c3") fail("gh: Update is not a fast forward (HTTP 422)");
else console.log("{}");
`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before}`;
  try {
    const store = githubStore({ repo: "o/r" });
    assert.equal(await store.read("beta"), null);
    assert.equal(await store.swap("beta", null, { leader: 1 }), "c1");
    assert.equal(await store.swap("beta", "c1", { leader: 2 }), "c2");
    assert.equal(await store.swap("beta", "c1", { leader: 3 }), null, "another writer was faster");
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(!calls.some((call) => call.route.includes("heads/")), "the branch itself is never read");
    assert.deepEqual(calls.find((call) => call.route === "git/trees").body.tree.map((entry) => entry.path), ["README"]);
    const commits = calls.filter((call) => call.route === "git/commits").map((call) => call.body);
    assert.deepEqual(commits.map((commit) => [commit.tree, commit.parents]), [["leasetree", []], ["leasetree", ["c1"]], ["leasetree", ["c1"]]]);
    assert.ok(calls.filter((call) => call.method === "PATCH").every((call) => call.body.force === false));
  } finally {
    process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GraphQL answers: bots get their suffix, a cut-off or foreign check list proves nothing", () => {
  const node = (extra = {}, contexts = {}) => ({
    number: 1, state: "OPEN", createdAt: iso(T0), isDraft: false, isCrossRepository: false, mergeStateStatus: "BEHIND", headRefOid: sha(1), baseRefName: "beta",
    author: { __typename: "User", login: "u" }, autoMergeRequest: { enabledBy: { __typename: "Bot", login: "factory" } }, labels: { nodes: [{ name: "x" }] },
    comments: { nodes: [{ createdAt: iso(T0), body: "<!-- t3-x -->", author: { __typename: "User", login: "github-actions" } }, { createdAt: iso(T0), body: "hi", author: null }] },
    commits: { nodes: [{ commit: { oid: sha(1), committedDate: iso(T0), statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [
      { __typename: "CheckRun", name: "unit", conclusion: "SUCCESS", startedAt: iso(T0 + 1) }, { __typename: "CheckRun", name: "unit", conclusion: "FAILURE", startedAt: iso(T0) },
      { __typename: "CheckRun", name: "build", conclusion: null, startedAt: null }, { __typename: "StatusContext", context: "agent-review", state: "SUCCESS", description: "PASS" },
    ], ...contexts } } } }] }, ...extra,
  });
  const read = fromGraphql(node());
  assert.equal(read.autoMergeRequest.enabledBy, APP);
  assert.deepEqual(read.comments.map((comment) => comment.author), ["github-actions"], "a user with the bot's name is not the bot");
  assert.equal(read.checks.filter((check) => check.name === "unit").at(-1).conclusion, "success");
  assert.deepEqual(read.agentReview, { state: "success", description: "PASS" });
  assert.deepEqual(fromGraphql(node({}, { pageInfo: { hasNextPage: true } })).checks, []);
  assert.deepEqual(fromGraphql(node({ headRefOid: sha(1, 2) })).checks, []);
});

test("the command refuses a real run without its credentials", () => {
  const script = new URL("../agent-merge-queue.mjs", import.meta.url);
  const result = spawnSync(process.execPath, [script.pathname, "--repo", "o/r"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(result.status, 2);
});
