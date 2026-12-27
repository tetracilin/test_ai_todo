#!/usr/bin/env python3
"""Moves cards that wait for GitHub. Called by `factoryctl.sh sync`. Deterministic: no model calls.

For every card in `review` that is assigned to the name in FACTORY_REVIEWER:
  merged into the base branch          -> done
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


def run(*cmd):
    done = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if done.returncode:
        raise RuntimeError(f"{' '.join(cmd[:4])}: {(done.stderr or done.stdout).strip()[:300]}")
    return done.stdout


def kanban(*args):
    return run("hermes", "-p", "default", "kanban", "--board", BOARD, *args)


def decide(pr, status, on_base, rounds):
    """Pure decision. Returns (action, reason); action is done, rework, park or wait."""
    if pr is None:
        return "park", "no pull request exists for this branch"
    number, labels = pr["number"], {label["name"] for label in pr["labels"]}
    if pr["state"] == "MERGED":
        return ("done", f"PR #{number} is merged") if on_base else ("wait", f"PR #{number} is merged but not on {BASE} yet")
    if pr["state"] != "OPEN":
        return "park", f"PR #{number} was closed without a merge"
    if labels & OWNER_LABELS:
        return "park", f"PR #{number} waits for the owner: {status.get('description') or 'see the review comment'}"
    if status.get("state") == "failure":
        reason = f"PR #{number}: {status.get('description') or 'review failed'}"
    elif pr["mergeStateStatus"] == "DIRTY":
        reason = f"PR #{number} conflicts with {BASE}"
    else:
        return "wait", f"PR #{number}: {status.get('description') or 'CI or review is running'}"
    return ("park", f"{reason} - {MAX_ROUNDS} rounds used") if rounds >= MAX_ROUNDS else ("rework", reason)


def findings(number, sha):
    comments = json.loads(run("gh", "pr", "view", str(number), "-R", REPO, "--json", "comments"))["comments"]
    marked = [c["body"] for c in comments
              if (c.get("author") or {}).get("login") in REVIEW_BOTS and f"t3-agent-review v1 sha={sha}" in c["body"]]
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
    status, merged = {}, False
    if pr and pr["state"] == "OPEN":
        rows = json.loads(run("gh", "api", f"repos/{REPO}/commits/{pr['headRefOid']}/statuses?per_page=100"))
        status = next((row for row in rows if row["context"] == "agent-review"), {})
    elif pr and pr["state"] == "MERGED":
        merged = on_base(pr["mergeCommit"]["oid"])
    log = BOUNCED / task
    rounds = len(log.read_text().split()) if log.exists() else 0
    action, reason = decide(pr, status, merged, rounds)

    if action == "done":
        kanban("complete", task, "--summary", f"{reason} into {BASE} as {pr['mergeCommit']['oid']} (reviewed head {pr['headRefOid']}).")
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


def main():
    rows = json.loads(kanban("list", "--status", "review", "--json"))
    rows = rows if isinstance(rows, list) else rows["tasks"]
    failed = 0
    for card in rows:
        if card["assignee"] != REVIEWER:
            continue
        try:
            sync(card)
        except (RuntimeError, subprocess.TimeoutExpired, KeyError, ValueError) as error:
            failed = 1
            print(f"{card['id']}\terror\t{error}", file=sys.stderr)
    return failed


if __name__ == "__main__":
    sys.exit(main())
