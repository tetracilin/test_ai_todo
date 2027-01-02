"""Tests for card-sync.py. Run: python3 scripts/factory/test_card_sync.py"""
import importlib.util
import json
import os
import pathlib
import shutil
import tempfile
import unittest
from unittest import mock

HOME = tempfile.TemporaryDirectory()
os.environ.update(BOARD="board", GH_REPO="owner/repo", BASE_BRANCH="beta", REPO_DIR="/nonexistent",
                  REVIEWER="github-factory", FACTORY_HOME=HOME.name)
spec = importlib.util.spec_from_file_location("card_sync", pathlib.Path(__file__).with_name("card-sync.py"))
card_sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(card_sync)

SHA = "a" * 40
FAIL = {"state": "failure", "description": "FAIL"}
LAST_ROUND = ("agent-pr", "agent-blocked", "needs-human")


def pull(*labels, state="OPEN", merge="BLOCKED"):
    return {"number": 7, "state": state, "labels": [{"name": name} for name in labels], "mergeStateStatus": merge,
            "headRefOid": SHA, "mergeCommit": {"oid": "b" * 40}}


def ci(attempt=1, status="completed", conclusion="failure"):
    return {"id": 42, "status": status, "conclusion": conclusion, "run_attempt": attempt}


def jobs(**kinds):
    """jobs(unit="code") is one finished attempt in which `unit` failed while testing the code."""
    steps = {"code": [{"name": "Unit tests (ui, cli)", "conclusion": "failure"}], "setup": [{"name": "Run actions/checkout@v7", "conclusion": "failure"}], "lost": []}
    return [{"name": "changes", "conclusion": "success", "steps": []}] + [{"name": name, "conclusion": "failure", "steps": steps[kind]} for name, kind in kinds.items()]


def marker(mode, sha=SHA, author="github-actions"):
    return {"author": {"login": author},
            "body": f"text\n\n<!-- t3-agent-review v1 sha={sha} patch=p verdict=FAIL mode={mode} date=2026-12-27 -->"}


class Decide(unittest.TestCase):
    def check(self, expected, *args, **kwargs):
        self.assertEqual(card_sync.decide(*args, **kwargs)[0], expected)

    def test_first_ci_failure_is_run_again(self):
        self.check("rerun", pull(), FAIL, False, 0, ci())

    def test_first_ci_failure_in_the_last_round_is_run_again(self):
        self.check("rerun", pull(*LAST_ROUND), FAIL, False, 3, ci())

    def test_ci_that_runs_or_passed_is_awaited(self):
        for run in (ci(2, "in_progress", None), ci(2, "queued", None), ci(2, conclusion="success")):
            for labels in ((), LAST_ROUND):
                self.check("wait", pull(*labels), FAIL, False, 0, run)

    def test_second_ci_failure_goes_back_to_the_worker(self):
        self.check("rework", pull(), FAIL, False, 0, ci(2))

    def test_second_ci_failure_in_the_last_round_is_parked(self):
        self.check("park", pull(*LAST_ROUND), FAIL, False, 2, ci(2))

    def test_round_limit(self):
        self.check("rework", pull(), FAIL, False, 2)
        self.check("park", pull(), FAIL, False, 3)

    def test_failed_review_goes_back_without_a_rerun(self):
        self.check("rework", pull(), FAIL, False, 0, None)

    def test_owner_labels_park(self):
        for label in ("needs-human", "agent-blocked"):
            self.check("park", pull(label), FAIL, False, 0)
        self.check("park", pull("needs-human"), {"state": "success", "description": "PASS - waits for the owner"}, False, 0)
        self.check("park", pull("agent-blocked"), {}, False, 0)

    def test_labels_left_from_the_last_round_do_not_park_a_review_that_is_coming_or_passed(self):
        for state in ("pending", "error"):
            self.check("wait", pull(*LAST_ROUND), {"state": state}, False, 3)
        self.check("wait", pull("agent-blocked"), {"state": "success"}, False, 3)

    def test_conflict_goes_back(self):
        self.check("refresh", pull(merge="DIRTY"), {}, False, 3)
        self.check("park", pull(merge="DIRTY"), {}, False, 0, conflicts=5)

    def test_finished_pull_requests(self):
        self.check("done", pull(state="MERGED"), {}, True, 0)
        self.check("wait", pull(state="MERGED"), {}, False, 0)
        self.check("park", pull(state="CLOSED"), {}, False, 0)
        self.check("park", None, {}, False, 0)


class FailedCi(unittest.TestCase):
    def ask(self, comments, runs=None):
        calls = []

        def fake(*cmd):
            calls.append(cmd)
            if cmd[1] == "pr":
                return json.dumps({"comments": comments})
            if "/attempts/" in cmd[2]:
                return json.dumps({"jobs": jobs(unit="code")})
            return json.dumps({"workflow_runs": [ci() | {"name": "t3-ci"}] if runs is None else runs})
        with mock.patch.object(card_sync, "run", fake):
            return card_sync.failed_ci(7, SHA), calls

    def test_ci_verdict_returns_the_run_of_this_commit(self):
        found, calls = self.ask([marker("claude"), marker("ci")])
        self.assertEqual(found, ci() | {"kind": "unproven"})
        self.assertIn(f"head_sha={SHA}", calls[1][2])

    def test_other_verdicts_return_nothing(self):
        for comments in ([], [marker("claude")], [marker("ci"), marker("claude")], [marker("ci", sha="c" * 40)],
                         [marker("ci", author="someone")]):
            self.assertIsNone(self.ask(comments)[0])

    def test_no_run(self):
        self.assertIsNone(self.ask([marker("ci")], runs=[])[0])


class ClassifyCi(unittest.TestCase):
    def check(self, expected, *attempts):
        self.assertEqual(card_sync.classify_ci(list(attempts)), expected)

    def test_kinds(self):
        self.check("unproven", jobs(unit="code"))
        self.check("coding", jobs(unit="code"), jobs(unit="code"))
        self.check("infrastructure", jobs(unit="setup"))
        self.check("infrastructure", jobs(unit="lost"))
        self.check("infrastructure", jobs(unit="code"), jobs(unit="setup"))

    def test_conflicting_signals_prove_nothing(self):
        self.check("unproven", jobs(unit="code"), jobs(build="code"))
        self.check("unproven", jobs(unit="setup"), jobs(unit="code"))
        self.check("unproven", jobs(unit="setup", build="code"))
        self.check("coding", jobs(unit="code"), jobs(unit="setup"), jobs(unit="code"))

    def test_the_gate_job_only_repeats(self):
        gate = {"name": "server-tests", "conclusion": "failure", "steps": [{"name": "Gate on the shards", "conclusion": "failure"}]}
        self.check("infrastructure", jobs(shard="setup") + [gate])
        self.check("unproven", [gate], [gate])

    def test_a_failed_package_install_is_not_an_outage(self):
        job = {"name": "unit", "conclusion": "failure", "steps": [{"name": "Run pnpm install --frozen-lockfile", "conclusion": "failure"}]}
        self.check("unproven", [job])
        self.check("coding", [job], [job])

    def test_nothing_to_read(self):
        self.check("unproven")
        self.check("unproven", [])


class GitHub:
    """One pull request, its CI run and the board, behind card_sync.run."""

    def __init__(self, *attempts, review=None, merge="BLOCKED", labels=()):
        self.pull, self.attempts, self.review = pull(*labels, merge=merge), list(attempts), review
        self.status_id, self.actions, self.broken, self.moved = 1, [], set(), None

    def __call__(self, *cmd):
        text = " ".join(cmd)
        for part in self.broken:
            if part in text:
                raise RuntimeError("502")
        if cmd[:3] == ("gh", "pr", "list"):
            answer = json.dumps([self.pull])
            if self.moved:
                self.pull, self.moved = self.pull | {"headRefOid": self.moved}, None
            return answer
        if cmd[:3] == ("gh", "pr", "view"):
            return json.dumps({"comments": [marker("claude" if self.review else "ci", sha=self.pull["headRefOid"])]})
        if "/statuses" in text:
            failed = self.review or self.attempts
            return json.dumps([FAIL | {"context": "agent-review", "id": self.status_id}] if failed else [])
        if "/attempts/" in text:
            return json.dumps({"jobs": self.attempts[int(text.split("/attempts/")[1].split("/")[0]) - 1]})
        if "/actions/workflows/" in text:
            return json.dumps({"workflow_runs": [ci(len(self.attempts)) | {"id": int(self.pull["headRefOid"][:1], 16) + 100}]})  # each commit has its own run
        if cmd[:3] == ("gh", "run", "rerun"):
            self.actions.append("rerun")
        elif cmd[0] == "hermes":
            verb = cmd[6]
            self.actions.append(verb + (":" + cmd[8].split(":")[0] if verb == "comment" else ""))
        return ""


class Sync(unittest.TestCase):
    def setUp(self):
        for folder in (card_sync.BOUNCED, card_sync.RETRIES):
            shutil.rmtree(folder, ignore_errors=True)
        self.now = 1_000_000
        self.addCleanup(lambda: card_sync.STOP_FILE.unlink(missing_ok=True))

    def go(self, github, minutes=0):
        """One sync. Returns what it did."""
        self.now += minutes * 60
        github.actions.clear()
        with mock.patch.object(card_sync, "run", github), mock.patch("builtins.print"), mock.patch.object(card_sync.time, "time", lambda: self.now):
            try:
                card_sync.sync({"id": "t_1", "branch_name": "t3-factory/t_1"})
            except RuntimeError:
                github.actions.append("ERROR")
        return list(github.actions)

    def rounds(self):
        return card_sync.Ledger("t_1").rounds(None)

    def test_a_first_failure_is_run_again_once_and_costs_no_round(self):
        github = GitHub(jobs(unit="code"), labels=LAST_ROUND)
        self.assertEqual(self.go(github), ["rerun"])
        self.assertEqual(self.go(github, 2), [], "GitHub still shows the old attempt")
        self.assertEqual(self.rounds(), 0)

    def test_a_real_fault_costs_one_round(self):
        github = GitHub(jobs(unit="code"))
        self.go(github)
        github.attempts.append(jobs(unit="code"))
        self.assertEqual(self.go(github, 20), ["comment:CHANGES (round 1 of 3)", "reopen-review"])
        self.assertEqual(self.rounds(), 1)

    def test_an_outage_is_repeated_with_pauses_and_then_recovers(self):
        github = GitHub(jobs(unit="setup"))
        self.assertEqual(self.go(github), ["rerun"])
        github.attempts.append(jobs(unit="setup"))
        self.assertEqual(self.go(github, 2), [], "too early")
        self.assertEqual(self.go(github, 10), ["rerun"])
        github.attempts, github.review = [], None
        self.assertEqual(self.go(github, 30), [])
        self.assertEqual(self.rounds(), 0)

    def test_an_outage_or_an_unclear_failure_does_not_repeat_for_ever(self):
        for kinds in (["setup"] * 9, ["code", "setup"] * 5):
            self.setUp()
            github, reruns = GitHub(), 0
            for number, kind in enumerate(kinds):
                github.attempts.append(jobs(**{f"job{number}": kind}))
                done = self.go(github, 60)
                reruns += done.count("rerun")
                if "block" in done:
                    break
            self.assertEqual((reruns, done), (3, ["reopen-review", "block"]))
            self.assertEqual(self.rounds(), 0)

    def test_new_commits_do_not_reset_the_limit_of_the_card(self):
        github, reruns = GitHub(), 0
        for number in range(9):
            github.pull = github.pull | {"headRefOid": f"{number}" * 40}
            github.attempts = [jobs(unit="setup")]
            reruns += self.go(github, 60).count("rerun")
        self.assertEqual(reruns, 6)

    def test_a_review_defect_costs_a_round_and_the_fourth_waits_for_the_owner(self):
        github = GitHub(review="FAIL")
        for number in range(1, 4):
            github.pull, github.status_id = github.pull | {"headRefOid": f"{number}" * 40}, number
            self.assertEqual(self.go(github), [f"comment:CHANGES (round {number} of 3)", "reopen-review"])
        github.pull, github.status_id = github.pull | {"headRefOid": "9" * 40}, 9
        self.assertEqual(self.go(github), ["reopen-review", "block"])

    def test_the_same_event_twice_counts_once(self):
        github = GitHub(review="FAIL")
        github.broken = {"reopen-review"}
        self.assertEqual(self.go(github), ["comment:CHANGES (round 1 of 3)", "ERROR"])
        github.broken = set()
        self.assertEqual(self.go(github), ["reopen-review"], "no second comment")
        self.assertEqual(self.rounds(), 1)

    def test_a_second_rejection_of_the_same_commit_is_a_new_round(self):
        github = GitHub(review="FAIL")
        self.go(github)
        github.status_id = 2
        self.assertEqual(self.go(github), ["comment:CHANGES (round 2 of 3)", "reopen-review"])

    def test_rounds_from_before_this_ledger_still_count(self):
        card_sync.BOUNCED.mkdir(parents=True)
        (card_sync.BOUNCED / "t_1").write_text("b" * 40 + "\n" + "c" * 40 + "\n")
        self.assertEqual(self.go(GitHub(review="FAIL"))[0], "comment:CHANGES (round 3 of 3)")

    def test_a_base_conflict_is_free_but_limited(self):
        github = GitHub(merge="DIRTY")
        for number in range(5):
            github.pull = github.pull | {"headRefOid": f"{number}" * 40}
            self.assertEqual(self.go(github), ["comment:CHANGES (base conflict, no coding round)", "reopen-review"])
        self.assertEqual(self.go(github), ["reopen-review", "block"], "the same commit again after it went back")
        self.assertEqual(self.rounds(), 0)

    def test_a_failure_of_an_older_commit_does_nothing(self):
        for github in (GitHub(review="FAIL"), GitHub(jobs(unit="code")), GitHub(merge="DIRTY")):
            github.moved = "f" * 40
            self.assertEqual(self.go(github), [])
        self.assertEqual(self.rounds(), 0)

    def test_stop_holds_every_repeat(self):
        card_sync.STOP_FILE.touch()
        for github in (GitHub(review="FAIL"), GitHub(jobs(unit="setup")), GitHub(merge="DIRTY")):
            self.assertEqual(self.go(github), [])
        self.assertFalse(card_sync.RETRIES.exists() or card_sync.BOUNCED.exists())
        card_sync.STOP_FILE.unlink()
        self.assertEqual(self.go(GitHub(jobs(unit="setup"))), ["rerun"])

    def test_a_rerun_that_github_refused_is_tried_again_and_then_given_up(self):
        github = GitHub(jobs(unit="setup"))
        github.broken = {"gh run rerun"}
        self.assertEqual(self.go(github), ["ERROR"])
        self.assertEqual(self.go(github, 2), ["ERROR"])
        github.broken = set()
        self.assertEqual(self.go(github, 2), ["rerun"])
        self.assertEqual(self.go(github, 61), ["reopen-review", "block"], "asked for, never started")

    def test_a_torn_last_line_does_not_break_the_ledger(self):
        card_sync.RETRIES.mkdir(parents=True)
        (card_sync.RETRIES / "t_1.jsonl").write_text('{"id": "rew')
        self.assertEqual(self.go(GitHub(review="FAIL"))[0], "comment:CHANGES (round 1 of 3)")
        self.assertEqual(self.rounds(), 1)


class CloseIfMerged(unittest.TestCase):
    def ask(self, found, on_base):
        with mock.patch.object(card_sync, "run", return_value=json.dumps(found)), \
                mock.patch.object(card_sync, "on_base", return_value=on_base), \
                mock.patch.object(card_sync, "kanban") as kanban, mock.patch("builtins.print"):
            card_sync.close_if_merged({"id": "t_1", "branch_name": "t3-factory/t_1"})
        return [call.args[:2] for call in kanban.call_args_list]

    def test_only_a_merge_that_reached_the_base_closes_the_card(self):
        self.assertEqual(self.ask([pull(state="MERGED")], True), [("complete", "t_1")])
        self.assertEqual(self.ask([pull(state="MERGED")], False), [])
        self.assertEqual(self.ask([], True), [])


if __name__ == "__main__":
    unittest.main()
