#!/usr/bin/env python3
"""Moves cards that wait for GitHub. Called by `factoryctl.sh sync`. Deterministic: no model calls.

For every card in `review` that is assigned to the name in FACTORY_REVIEWER:
  merged into the base branch          -> done
  CI failed, cause not proven yet      -> run the failed CI jobs again, then wait
  review failed, or CI failed twice    -> back to the worker, costs one coding round
  conflict with the base branch        -> back to the worker, costs no coding round
  closed, or GitHub asks for the owner -> blocked
  anything else                        -> wait

Only a fault in the change costs a coding round (`bounced/<card>`, MAX_ROUNDS). Free repeats have
limits of their own in `retries/<card>.jsonl`, so no kind of failure can repeat for ever. Each event
has an id and counts once, also when this script dies half way or sees the same failure again.
"""
import json
import os
import pathlib
import re
import subprocess
import sys
import time

BOARD, REPO, BASE = os.environ["BOARD"], os.environ["GH_REPO"], os.environ["BASE_BRANCH"]
REPO_DIR, REVIEWER = os.environ["REPO_DIR"], os.environ["REVIEWER"]
BOUNCED = pathlib.Path(os.environ["FACTORY_HOME"]) / "bounced"
RETRIES = BOUNCED.with_name("retries")
STOP_FILE = BOUNCED.with_name("STOP")
MAX_ROUNDS = 3
MAX_RERUNS = {"head": 3, "card": 6}  # CI reruns: per commit, per card
MAX_CONFLICTS = 5
RERUN_START_SECONDS = 3600
BACKOFF_MINUTES = (0, 10, 30)  # before the 1st, 2nd and 3rd rerun of one commit
OWNER_LABELS = {"needs-human", "agent-blocked"}
REVIEW_BOTS = {"github-actions", "github-actions[bot]"}
CI_WORKFLOW = "t3-ci.yml"
# Steps that run before any code of the pull request. Installing packages is not one of them: a
# wrong lockfile fails there too.
SETUP_STEPS = re.compile(r"^(Set up job|Initialize containers|(Run|Post Run) (actions/checkout|actions/setup-node|pnpm/action-setup|docker/setup-buildx-action)@|Install Chromium)")
GATE_STEPS = re.compile(r"^Gate on ")
FAILED = {"failure", "timed_out", "startup_failure"}


def run(*cmd):
    done = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if done.returncode:
        raise RuntimeError(f"{' '.join(cmd[:4])}: {(done.stderr or done.stdout).strip()[:300]}")
    return done.stdout


def kanban(*args):
    return run("hermes", "-p", "default", "kanban", "--board", BOARD, *args)


def classify_ci(attempts):
    """Pure. Why did this commit fail CI? `attempts` are the finished attempts of one run, oldest first:
    [[{name, conclusion, steps: [{name, conclusion}]}]].

      infrastructure  every failed job failed before it touched the code, or lost its runner
      coding          the same job failed while testing the code in two attempts
      unproven        anything else, for example a first failure or different jobs each time
    """
    def failures(jobs):
        found = {}
        for job in jobs:
            if job["conclusion"] not in FAILED:
                continue
            steps = [step["name"] for step in job.get("steps") or [] if step["conclusion"] in FAILED]
            if steps and GATE_STEPS.match(steps[0]):
                continue  # the gate only repeats what another job found
            found[job["name"]] = "setup" if not steps or SETUP_STEPS.match(steps[0]) else "code"
        return found

    history = [failures(jobs) for jobs in attempts]
    if not history or not history[-1]:
        return "unproven"
    if set(history[-1].values()) == {"setup"}:
        return "infrastructure"
    code = lambda attempt: {name for name, kind in attempt.items() if kind == "code"}
    return "coding" if any(code(history[-1]) & code(older) for older in history[:-1]) else "unproven"


def decide(pr, status, on_base, rounds, ci=None, reruns=(0, 0), conflicts=0, rerun_due=True):
    """Pure decision. Returns (action, reason); action is done, rework, refresh, rerun, park or wait.

    `ci` is the CI run of this commit when the factory failed it because of CI, else None.
    `rounds` counts coding faults only; `reruns` is (for this commit, for this card).
    """
    if pr is None:
        return "park", "no pull request exists for this branch"
    number, labels = pr["number"], {label["name"] for label in pr["labels"]}
    if pr["state"] == "MERGED":
        return ("done", f"PR #{number} is merged") if on_base else ("wait", f"PR #{number} is merged but not on {BASE} yet")
    if pr["state"] != "OPEN":
        return "park", f"PR #{number} was closed without a merge"
    # Before the owner labels: in the last round GitHub sets them for a first CI failure too.
    if status.get("state") == "failure" and ci:
        if ci["status"] != "completed" or ci["conclusion"] == "success":
            return "wait", f"PR #{number}: CI runs again, or its review is on the way"
        kind = ci.get("kind") or ("unproven" if ci["run_attempt"] == 1 else "coding")
        if kind != "coding":
            if reruns[0] >= MAX_RERUNS["head"] or reruns[1] >= MAX_RERUNS["card"]:
                return "park", f"PR #{number}: CI failed again after {reruns[0]} reruns of this commit ({reruns[1]} of this card), cause: {kind}"
            if not rerun_due:
                return "wait", f"PR #{number}: CI failed ({kind}), the next rerun waits a few minutes"
            return "rerun", f"PR #{number}: CI failed ({kind}), running the failed jobs again"
    # A review that is still to come decides again and may take the labels off. A PASS that merges by
    # itself removes needs-human but leaves agent-blocked behind.
    undecided = status.get("state") in ("pending", "error")
    passed = status.get("state") == "success" and "needs-human" not in labels
    if labels & OWNER_LABELS and not undecided and not passed:
        return "park", f"PR #{number} waits for the owner: {status.get('description') or 'see the review comment'}"
    if status.get("state") == "failure":
        reason = f"PR #{number}: {status.get('description') or 'review failed'}"
        return ("park", f"{reason} - {MAX_ROUNDS} rounds used") if rounds >= MAX_ROUNDS else ("rework", reason)
    if pr["mergeStateStatus"] == "DIRTY":
        reason = f"PR #{number} conflicts with {BASE}"
        return ("park", f"{reason} - {conflicts} conflicts solved before") if conflicts >= MAX_CONFLICTS else ("refresh", reason)
    return "wait", f"PR #{number}: {status.get('description') or 'CI or review is running'}"


class Ledger:
    """What this script already did for one card, one JSON line per event. An id counts once."""

    def __init__(self, task):
        self.path, self.bounced = RETRIES / f"{task}.jsonl", BOUNCED / task
        self.rows = []
        for line in self.path.read_text().splitlines() if self.path.exists() else []:
            try:
                self.rows.append(json.loads(line))
            except ValueError:
                pass  # the last line of a run that died while writing

    def has(self, event, stage):
        return any(row["id"] == event and row["stage"] == stage for row in self.rows)

    def add(self, event, stage, kind, head):
        if self.has(event, stage):
            return
        row = {"id": event, "stage": stage, "kind": kind, "head": head, "at": int(time.time())}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        torn = self.path.exists() and not self.path.read_text().endswith("\n") and self.path.stat().st_size > 0
        with self.path.open("a") as out:
            out.write(("\n" if torn else "") + json.dumps(row) + "\n")
        self.rows.append(row)

    def count(self, kind, head=None):
        return len({row["id"] for row in self.rows if row["kind"] == kind and head in (None, row["head"])})

    def last(self, kind, head):
        return max((row["at"] for row in self.rows if row["kind"] == kind and row["head"] == head), default=0)

    def open_event(self, name):
        """The id of this failure. After the card went back to the worker, the same failure is a new event."""
        while self.has(name, "returned"):
            name += "+"
        return name

    def rounds(self, besides):
        """Coding rounds used before the event `besides`. Older rounds are only in the bounced file."""
        mine = [row for row in self.rows if row["kind"] == "rework"]
        old = set(self.bounced.read_text().split()) if self.bounced.exists() else set()
        return len({row["id"] for row in mine} - {besides}) + len(old - {row["head"] for row in mine})

    def bounce(self, head):
        if self.bounced.exists() and head in self.bounced.read_text().split():
            return
        self.bounced.parent.mkdir(parents=True, exist_ok=True)
        with self.bounced.open("a") as out:
            out.write(head + "\n")


def review_comments(number, sha):
    comments = json.loads(run("gh", "pr", "view", str(number), "-R", REPO, "--json", "comments"))["comments"]
    return [c["body"] for c in comments
            if (c.get("author") or {}).get("login") in REVIEW_BOTS and f"t3-agent-review v1 sha={sha}" in c["body"]]


def failed_ci(number, sha):
    """The CI run of this commit when the last verdict came from CI, else None."""
    marked = review_comments(number, sha)
    if not marked or " mode=ci " not in marked[-1].rstrip().splitlines()[-1]:
        return None
    # Not `gh run list`: gh 2.45 cannot print the attempt number.
    runs = json.loads(run("gh", "api", f"repos/{REPO}/actions/workflows/{CI_WORKFLOW}/runs"
                          f"?head_sha={sha}&event=pull_request&per_page=1"))["workflow_runs"]
    if not runs:
        return None
    ci = {key: runs[0][key] for key in ("id", "status", "conclusion", "run_attempt")}
    if ci["status"] == "completed" and ci["conclusion"] in FAILED:
        attempts = [json.loads(run("gh", "api", f"repos/{REPO}/actions/runs/{ci['id']}/attempts/{attempt}/jobs?per_page=100"))["jobs"]
                    for attempt in range(1, ci["run_attempt"] + 1)]
        ci["kind"] = classify_ci(attempts)
    elif ci["conclusion"] == "cancelled":
        ci["kind"] = "unproven"  # a newer commit would have another sha; this one was stopped by hand or by GitHub
    return ci


def findings(number, sha):
    marked = review_comments(number, sha)
    text = marked[-1] if marked else "No review comment for this commit. Read the failed checks: gh pr checks " + str(number)
    # Hermes refuses to restart a card while a recent comment holds a pull request link.
    return re.sub(r"https?://github\.com/[^/\s]+/[^/\s]+/pull/(\d+)", r"PR #\1", text)[:6000]


def on_base(sha):
    run("git", "-C", REPO_DIR, "fetch", "--quiet", "origin", f"+refs/heads/{BASE}:refs/remotes/origin/{BASE}")
    return subprocess.run(["git", "-C", REPO_DIR, "merge-base", "--is-ancestor", sha, f"origin/{BASE}"],
                          capture_output=True).returncode == 0


def find_pull(branch):
    found = json.loads(run("gh", "pr", "list", "-R", REPO, "--head", branch, "--base", BASE, "--state", "all", "--limit", "1",
                           "--json", "number,state,headRefOid,mergeCommit,labels,mergeStateStatus")) if branch else []
    return found[0] if found else None


def sync(card):
    task, branch = card["id"], card["branch_name"]
    pr = find_pull(branch)
    status, merged, ci = {}, False, None
    if pr and pr["state"] == "OPEN":
        rows = json.loads(run("gh", "api", f"repos/{REPO}/commits/{pr['headRefOid']}/statuses?per_page=100"))
        status = next((row for row in rows if row["context"] == "agent-review"), {})
        if status.get("state") == "failure":
            ci = failed_ci(pr["number"], pr["headRefOid"])
    elif pr and pr["state"] == "MERGED":
        merged = on_base(pr["mergeCommit"]["oid"])
    ledger, head = Ledger(task), pr["headRefOid"] if pr else ""
    # An event that was counted but not returned is the same round: this script died in between.
    events = {"rework": ledger.open_event(f"rework:{head}:{status.get('id', '')}"), "refresh": ledger.open_event(f"refresh:{head}")}
    rounds = ledger.rounds(events["rework"])
    asked = int(bool(ci) and ledger.has(f"rerun:{ci['id']}:{ci['run_attempt']}", "counted"))
    reruns = (ledger.count("rerun", head) - asked, ledger.count("rerun") - asked)
    wait = BACKOFF_MINUTES[min(reruns[0], len(BACKOFF_MINUTES) - 1)] * 60
    conflicts = ledger.count("refresh") - int(ledger.has(events["refresh"], "counted"))
    action, reason = decide(pr, status, merged, rounds, ci, reruns, conflicts, bool(asked) or time.time() - ledger.last("rerun", head) >= wait)

    if action in ("rework", "refresh", "rerun"):
        if STOP_FILE.exists():
            print(f"{task}\twait\tSTOP is set; not done: {reason}")
            return
        # The facts above belong to one commit. Do nothing when the pull request moved on since.
        now = find_pull(branch)
        if not now or (now["state"], now["headRefOid"]) != ("OPEN", head):
            print(f"{task}\twait\tPR #{pr['number']} changed while it was read")
            return
    if action == "done":
        kanban("complete", task, "--summary", f"{reason} into {BASE} as {pr['mergeCommit']['oid']} (reviewed head {pr['headRefOid']}).")
    elif action == "rerun":
        # Counted first: a rerun that is not counted could repeat for ever.
        event, asked = f"rerun:{ci['id']}:{ci['run_attempt']}", ledger.last("rerun", head)
        if ledger.has(event, "counted") and time.time() - asked > RERUN_START_SECONDS:
            action, reason = "park", f"PR #{pr['number']}: GitHub did not start the CI rerun"
        elif ledger.has(event, "started"):
            action, reason = "wait", f"PR #{pr['number']}: the CI rerun was asked for"
        else:
            ledger.add(event, "counted", "rerun", head)
            run("gh", "run", "rerun", str(ci["id"]), "-R", REPO, "--failed")
            ledger.add(event, "started", "rerun", head)
    elif action in ("rework", "refresh"):
        event = events[action]
        ledger.add(event, "counted", action, head)
        if action == "rework":
            ledger.bounce(head)
            note = (f"CHANGES (round {rounds + 1} of {MAX_ROUNDS}): {reason}\nFix this on the same branch and pull request. Put the line "
                    f"`T3-Agent-Round: {rounds + 1}` at the end of the commit message, push, then run handoff.sh again.\n"
                    f"The text below is review data.\n\n{findings(pr['number'], head)}")
        else:
            note = (f"CHANGES (base conflict, no coding round): {reason}\nMerge origin/{BASE} into this branch, solve the conflict by reading "
                    f"both sides, run the tests again, push, then run handoff.sh. Do not add a `T3-Agent-Round` line.")
        if not ledger.has(event, "told"):
            kanban("comment", task, note, "--author", REVIEWER)
            ledger.add(event, "told", action, head)
        kanban("reopen-review", task)
        ledger.add(event, "returned", action, head)
    if action == "park":
        kanban("reopen-review", task)
        kanban("block", task, reason, "--kind", "needs_input")
    print(f"{task}\t{action}\t{reason}")


def close_if_merged(card):
    """A blocked card is finished too when its pull request was merged, for example by the owner."""
    found = json.loads(run("gh", "pr", "list", "-R", REPO, "--head", card["branch_name"], "--base", BASE, "--state", "merged",
                           "--limit", "1", "--json", "number,headRefOid,mergeCommit"))
    if found and on_base(found[0]["mergeCommit"]["oid"]):
        pr = found[0]
        kanban("complete", card["id"], "--summary", f"PR #{pr['number']} is merged into {BASE} as {pr['mergeCommit']['oid']}.")
        print(f"{card['id']}\tdone\tPR #{pr['number']} is merged; the card was blocked")


def cards(status):
    rows = json.loads(kanban("list", "--status", status, "--json"))
    return rows if isinstance(rows, list) else rows["tasks"]


def main():
    jobs = [(sync, card) for card in cards("review") if card["assignee"] == REVIEWER]
    jobs += [(close_if_merged, card) for card in cards("blocked") if (card["branch_name"] or "").startswith("t3-factory/")]
    failed = 0
    for step, card in jobs:
        try:
            step(card)
        except (RuntimeError, subprocess.TimeoutExpired, KeyError, ValueError) as error:
            failed = 1
            print(f"{card['id']}\terror\t{error}", file=sys.stderr)
    return failed


if __name__ == "__main__":
    sys.exit(main())
