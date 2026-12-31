"""Tests for card-sync.py. Run: python3 scripts/factory/test_card_sync.py"""
import importlib.util
import json
import os
import pathlib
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
        self.check("rework", pull(merge="DIRTY"), {}, False, 0)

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
            return json.dumps({"workflow_runs": [ci() | {"name": "t3-ci"}] if runs is None else runs})
        with mock.patch.object(card_sync, "run", fake):
            return card_sync.failed_ci(7, SHA), calls

    def test_ci_verdict_returns_the_run_of_this_commit(self):
        found, calls = self.ask([marker("claude"), marker("ci")])
        self.assertEqual(found, ci())
        self.assertIn(f"head_sha={SHA}", calls[-1][2])

    def test_other_verdicts_return_nothing(self):
        for comments in ([], [marker("claude")], [marker("ci"), marker("claude")], [marker("ci", sha="c" * 40)],
                         [marker("ci", author="someone")]):
            self.assertIsNone(self.ask(comments)[0])

    def test_no_run(self):
        self.assertIsNone(self.ask([marker("ci")], runs=[])[0])


class Sync(unittest.TestCase):
    def test_rerun_starts_only_the_failed_jobs_and_costs_no_round(self):
        calls = []

        def fake(*cmd):
            calls.append(cmd)
            if cmd[:3] == ("gh", "pr", "list"):
                return json.dumps([pull(*LAST_ROUND)])
            if cmd[:3] == ("gh", "pr", "view"):
                return json.dumps({"comments": [marker("ci")]})
            if "/statuses" in cmd[2]:
                return json.dumps([FAIL | {"context": "agent-review"}])
            if "/actions/workflows/" in cmd[2]:
                return json.dumps({"workflow_runs": [ci()]})
            return ""
        with mock.patch.object(card_sync, "run", fake), mock.patch("builtins.print"):
            card_sync.sync({"id": "t_1", "branch_name": "t3-factory/t_1"})
        self.assertEqual(calls[-1], ("gh", "run", "rerun", "42", "-R", "owner/repo", "--failed"))
        self.assertFalse([cmd for cmd in calls if cmd[0] == "hermes"])
        self.assertFalse((card_sync.BOUNCED / "t_1").exists())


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
