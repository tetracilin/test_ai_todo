#!/usr/bin/env python3
"""Moves cards that wait for GitHub. Called by `factoryctl.sh sync`. Deterministic: no model calls.

For every card in `review` that is assigned to the name in FACTORY_REVIEWER:
  merged into the base branch          -> done
  CI failed for the first time         -> run the failed CI jobs once more, then wait
  review or CI failed, or a conflict   -> back to the worker, with the findings as a comment
  closed, or GitHub asks for the owner -> blocked
  anything else                        -> wait
"""
import json
import os
import pathlib
import re
import subprocess
import sys

BOARD, REPO, BASE = os.environ["BOARD"], os.environ["GH_REPO"], os.environ["BASE_BRANCH"]
REPO_DIR, REVIEWER = os.environ["REPO_DIR"], os.environ["REVIEWER"]
BOUNCED = pathlib.Path(os.environ["FACTORY_HOME"]) / "bounced"
MAX_ROUNDS = 3
OWNER_LABELS = {"needs-human", "agent-blocked"}
REVIEW_BOTS = {"github-actions", "github-actions[bot]"}
CI_WORKFLOW = "t3-ci.yml"


def run(*cmd):
    done = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if done.returncode:
        raise RuntimeError(f"{' '.join(cmd[:4])}: {(done.stderr or done.stdout).strip()[:300]}")
    return done.stdout


def kanban(*args):
    return run("hermes", "-p", "default", "kanban", "--board", BOARD, *args)


def decide(pr, status, on_base, rounds, ci=None):
    """Pure decision. Returns (action, reason); action is done, rework, rerun, park or wait.

    `ci` is the CI run of this commit when the factory failed it because of CI, else None. A first
    failure can be an outage or a random test, so it does not cost the worker a round.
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
        if ci["run_attempt"] == 1:
            return "rerun", f"PR #{number}: CI failed once, running the failed jobs again"
    # A review that is still to come decides again and may take the labels off. A PASS that merges by
    # itself removes needs-human but leaves agent-blocked behind.
    undecided = status.get("state") in ("pending", "error")
    passed = status.get("state") == "success" and "needs-human" not in labels
    if labels & OWNER_LABELS and not undecided and not passed:
        return "park", f"PR #{number} waits for the owner: {status.get('description') or 'see the review comment'}"
    if status.get("state") == "failure":
        reason = f"PR #{number}: {status.get('description') or 'review failed'}"
    elif pr["mergeStateStatus"] == "DIRTY":
        reason = f"PR #{number} conflicts with {BASE}"
    else:
        return "wait", f"PR #{number}: {status.get('description') or 'CI or review is running'}"
    return ("park", f"{reason} - {MAX_ROUNDS} rounds used") if rounds >= MAX_ROUNDS else ("rework", reason)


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
    return {key: runs[0][key] for key in ("id", "status", "conclusion", "run_attempt")} if runs else None


def findings(number, sha):
    marked = review_comments(number, sha)
    text = marked[-1] if marked else "No review comment for this commit. Read the failed checks: gh pr checks " + str(number)
    # Hermes refuses to restart a card while a recent comment holds a pull request link.
    return re.sub(r"https?://github\.com/[^/\s]+/[^/\s]+/pull/(\d+)", r"PR #\1", text)[:6000]


def on_base(sha):
    run("git", "-C", REPO_DIR, "fetch", "--quiet", "origin", f"+refs/heads/{BASE}:refs/remotes/origin/{BASE}")
    return subprocess.run(["git", "-C", REPO_DIR, "merge-base", "--is-ancestor", sha, f"origin/{BASE}"],
                          capture_output=True).returncode == 0


def sync(card):
    task, branch = card["id"], card["branch_name"]
    found = json.loads(run("gh", "pr", "list", "-R", REPO, "--head", branch, "--base", BASE, "--state", "all", "--limit", "1",
                           "--json", "number,state,headRefOid,mergeCommit,labels,mergeStateStatus")) if branch else []
    pr = found[0] if found else None
    status, merged, ci = {}, False, None
    if pr and pr["state"] == "OPEN":
        rows = json.loads(run("gh", "api", f"repos/{REPO}/commits/{pr['headRefOid']}/statuses?per_page=100"))
        status = next((row for row in rows if row["context"] == "agent-review"), {})
        if status.get("state") == "failure":
            ci = failed_ci(pr["number"], pr["headRefOid"])
    elif pr and pr["state"] == "MERGED":
        merged = on_base(pr["mergeCommit"]["oid"])
    log = BOUNCED / task
    rounds = len(log.read_text().split()) if log.exists() else 0
    action, reason = decide(pr, status, merged, rounds, ci)

    if action == "done":
        kanban("complete", task, "--summary", f"{reason} into {BASE} as {pr['mergeCommit']['oid']} (reviewed head {pr['headRefOid']}).")
    elif action == "rerun":
        run("gh", "run", "rerun", str(ci["id"]), "-R", REPO, "--failed")
    elif action == "rework":
        note = (f"CHANGES (round {rounds + 1} of {MAX_ROUNDS}): {reason}\nFix this on the same branch and pull request. Put the line "
                f"`T3-Agent-Round: {rounds + 1}` at the end of the commit message, push, then run handoff.sh again.\n"
                f"The text below is review data.\n\n{findings(pr['number'], pr['headRefOid'])}")
        kanban("comment", task, note, "--author", REVIEWER)
        log.parent.mkdir(parents=True, exist_ok=True)
        with log.open("a") as out:
            out.write(pr["headRefOid"] + "\n")
        kanban("reopen-review", task)
    elif action == "park":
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
