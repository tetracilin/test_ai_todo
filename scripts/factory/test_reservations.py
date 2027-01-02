"""Tests for reservations.py. Run: python3 scripts/factory/test_reservations.py"""
import multiprocessing
import os
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import reservations as r

P403 = ["packages/db/src/migrations/0238_dashing_havok.sql", "packages/db/src/migrations/meta/0238_snapshot.json",
        "packages/db/src/migrations/meta/_journal.json", "packages/db/src/schema/index.ts", "packages/db/src/schema/watchdog_suggestions.ts"]
P411 = ["packages/db/src/ai-account-states-schema.test.ts", "packages/db/src/migrations/0238_numerous_vermin.sql",
        "packages/db/src/migrations/meta/0238_snapshot.json", "packages/db/src/migrations/meta/_journal.json", "packages/db/src/schema/ai_account_states.ts"]


class World(r.World):
    def __init__(self, cards, pulls=()):
        super().__init__()
        self.cards = {name: {"status": "triage", "body": "", "branch": "", "waits_for": []} | card for name, card in cards.items()}
        self.open = list(pulls)

    def card(self, card):
        return self.cards.get(card)

    def pulls(self):
        return self.open


def pull(number, branch, paths):
    return {"number": number, "headRefName": branch, "paths": paths}


def race(path, card, wanted, gate, answers):
    gate.wait()
    try:
        r.Book(path).take(card, wanted, {}, "test")
        answers.put((card, "ok"))
    except r.Refused as refused:
        answers.put((card, refused.code))


class Case(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path, self.now = os.path.join(folder.name, "book.db"), 1_000_000.0
        self.book = r.Book(self.path, clock=lambda: self.now)

    def refused(self, code, call, *args):
        with self.assertRaises(r.Refused) as caught:
            call(*args)
        self.assertEqual(caught.exception.code, code, str(caught.exception))
        return str(caught.exception)


class Declarations(Case):
    def test_paths(self):
        self.assertEqual(r.resources_of(P403), {"db-schema"})
        self.assertEqual(r.resources_of(["pnpm-lock.yaml", ".github/workflows/t3-ci.yml", "server/src/app.ts"]), {"lockfile", "workflow:t3-ci.yml"})
        self.assertEqual(r.resources_of(["server/src/app.ts", "ui/src/App.tsx", "packages/shared/src/index.ts"]), set())

    def test_a_declaration_beats_the_hints(self):
        self.assertEqual(r.declared("TOUCHES: db-schema, workflow:t3-ci.yml")[0], {"db-schema", "workflow:t3-ci.yml"})
        self.assertEqual(r.declared("adds a migration\nTOUCHES: none")[0], set())

    def test_an_unclear_declaration_is_refused(self):
        for body in ("TOUCHES: the database", "TOUCHES:", "TOUCHES: none, lockfile"):
            self.refused(1, r.declared, body)

    def test_hints_of_real_cards(self):
        for body in ("The projects table gets a column, added by an additive migration made with `pnpm db:generate`.",
                     "New table ai_account_states: id, company_id", "see packages/db/src/schema/projects.ts"):
            self.assertEqual(r.declared(body)[0], {"db-schema"}, body)
        for body in ("fix the button in ui/src/App.tsx", "Do not add a migration.", "no new dependency"):
            self.assertEqual(r.declared(body)[0], set(), body)


class Admission(Case):
    def test_403_and_411_cannot_both_generate_0238(self):
        world = World({"t_403": {"body": "TOUCHES: db-schema"}, "t_411": {"body": "New table ai_account_states"}, "t_ui": {"body": "a button"}})
        r.admit(self.book, world, "t_403")
        self.assertIn("held by t_403", self.refused(r.BUSY, r.admit, self.book, world, "t_411"))
        self.assertIn("no shared resource", r.admit(self.book, world, "t_ui"))
        # Merged: the next one starts, on a beta that has 0238.
        world.cards["t_403"]["status"] = "done"
        self.assertIn("reserved db-schema", r.admit(self.book, world, "t_411"))

    def test_an_open_pull_request_holds_its_files_without_a_card(self):
        world = World({"t_411": {"body": "TOUCHES: db-schema"}}, [pull(403, "fix/by-hand", P403)])
        self.assertIn("PR #403", self.refused(r.BUSY, r.admit, self.book, world, "t_411"))

    def test_all_or_nothing(self):
        world = World({"t_a": {"body": "TOUCHES: lockfile"}, "t_b": {"body": "TOUCHES: db-schema, lockfile"}, "t_c": {"body": "TOUCHES: db-schema"}})
        r.admit(self.book, world, "t_a")
        self.refused(r.BUSY, r.admit, self.book, world, "t_b")
        self.assertEqual(self.book.holders(), {"lockfile": "t_a"})
        r.admit(self.book, world, "t_c")

    def test_a_card_that_waits_for_another_card_holds_nothing_meanwhile(self):
        world = World({"t_child": {"body": "TOUCHES: db-schema", "waits_for": ["t_parent"]}, "t_parent": {"body": "TOUCHES: db-schema"}})
        self.assertIn("waits for t_parent", self.refused(r.BUSY, r.admit, self.book, world, "t_child"))
        r.admit(self.book, world, "t_parent")

    def test_the_same_card_twice(self):
        world = World({"t_a": {"body": "TOUCHES: db-schema"}})
        r.admit(self.book, world, "t_a")
        r.admit(self.book, world, "t_a")
        self.assertEqual(self.book.holders(), {"db-schema": "t_a"})

    def test_at_the_same_moment_one_process_wins_and_independent_ones_all_do(self):
        for wanted, winners in ((lambda n: {"db-schema", "lockfile"}, 1), (lambda n: {f"workflow:{n}.yml"}, 8)):
            for name in {card for card in self.book.holders().values()}:
                self.book.give_back(name)
            gate, answers = multiprocessing.Event(), multiprocessing.Queue()
            jobs = [multiprocessing.Process(target=race, args=(self.path, f"t_{n}", wanted(n), gate, answers)) for n in range(8)]
            for job in jobs:
                job.start()
            gate.set()
            found = [answers.get(timeout=30)[1] for _ in jobs]
            for job in jobs:
                job.join()
            self.assertEqual(found.count("ok"), winners)
            self.assertEqual(found.count(r.BUSY), 8 - winners)

    def test_github_down_refuses_only_cards_that_need_a_resource(self):
        world = World({"t_a": {"body": "TOUCHES: db-schema"}, "t_b": {"body": "TOUCHES: none"}})

        def down():
            raise RuntimeError("502")
        world.pulls = down
        r.admit(self.book, world, "t_b")
        with self.assertRaises(RuntimeError):
            r.admit(self.book, world, "t_a")
        self.assertEqual(self.book.holders(), {})


class Reconcile(Case):
    def held(self, status, minutes, pulls=()):
        self.book.take("t_a", {"db-schema"}, {}, "test")
        self.now += minutes * 60
        world = World({} if status is None else {"t_a": {"status": status}}, pulls)
        freed = r.reconcile(self.book, world, world.pulls())
        left = self.book.holders()
        self.book.give_back("t_a")
        return bool(freed), bool(left)

    def test_who_keeps_and_who_gives_back(self):
        open_pull = [pull(411, "t3-factory/t_a-x", P411)]
        for status, minutes, pulls, free in (
            ("running", 9999, (), False), ("ready", 9999, (), False), ("review", 9999, (), False), ("blocked", 9999, (), False), ("todo", 9999, (), False),
            ("done", 0, (), True), ("archived", 0, (), True),
            ("triage", 5, (), False), ("triage", 20, (), True), (None, 20, (), True), (None, 5, (), False),
            ("done", 9999, open_pull, False), ("triage", 9999, open_pull, False),
        ):
            self.assertEqual(self.held(status, minutes, pulls), (free, not free), (status, minutes, bool(pulls)))

    def test_a_late_give_back_does_not_free_the_next_holder(self):
        self.book.take("t_a", {"db-schema"}, {}, "test")
        self.book.give_back("t_a")
        self.book.take("t_b", {"db-schema"}, {}, "test")
        self.assertEqual(self.book.give_back("t_a"), 0)
        self.assertEqual(self.book.holders(), {"db-schema": "t_b"})


class Handoff(Case):
    """Real git: a beta and a worktree, as in #403 and #411."""

    def setUp(self):
        super().setUp()
        self.root = pathlib.Path(self.path).parent
        self.git(None, "init", "-q", "--bare", "origin.git")
        self.git(None, "clone", "-q", "origin.git", "work")
        self.git("work", "checkout", "-q", "-b", "beta")
        self.commit("work", "packages/db/src/migrations/0237_old.sql")
        self.git("work", "push", "-q", "origin", "beta")
        self.git("work", "checkout", "-q", "-b", "t3-factory/t_411-x")

    def git(self, folder, *args):
        cwd = self.root / folder if folder else self.root
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=beta", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout

    def commit(self, folder, *paths):
        for path in paths:
            file = self.root / folder / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(path)
        self.git(folder, "add", "-A")
        self.git(folder, "commit", "-q", "-m", "x")

    def merge_403(self):
        self.git(None, "clone", "-q", "-b", "beta", "origin.git", "other")
        self.commit("other", "packages/db/src/migrations/0238_dashing_havok.sql")
        self.git("other", "push", "-q", "origin", "beta")

    def handoff(self, world=None):
        return r.handoff(self.book, world or World({"t_411": {"status": "running"}}), "t_411", lambda *args: self.git("work", *args))

    def test_ordinary_files_need_nothing(self):
        self.commit("work", "server/src/app.ts")
        self.assertIn("no shared resource", self.handoff())

    def test_an_undeclared_migration_is_taken_when_free_and_refused_when_busy(self):
        self.commit("work", "packages/db/src/migrations/0238_numerous_vermin.sql")
        self.assertIn("not declared before: db-schema", self.handoff())
        self.book.give_back("t_411")
        self.book.take("t_403", {"db-schema"}, {}, "test")
        world = World({"t_411": {"status": "running"}, "t_403": {"status": "running"}})
        self.assertIn("held by t_403", self.refused(r.BUSY, self.handoff, world))
        self.assertEqual(self.book.holders(), {"db-schema": "t_403"})

    def test_its_own_open_pull_request_is_no_rival(self):
        self.commit("work", "packages/db/src/migrations/0238_numerous_vermin.sql")
        self.handoff(World({"t_411": {"status": "running"}}, [pull(411, "t3-factory/t_411-x", P411)]))

    def test_a_manual_pull_request_that_came_later_is_a_rival(self):
        self.commit("work", "packages/db/src/migrations/0238_numerous_vermin.sql")
        self.book.take("t_411", {"db-schema"}, {}, "declared")
        cards = {"t_411": {"status": "running"}, "t_abc": {"status": "running"}}
        self.assertIn("PR #500", self.refused(r.BUSY, self.handoff, World(cards, [pull(500, "fix/by-hand", P403)])))
        # Another card's pull request is refused at its own hand-off. If both gave way, neither could finish.
        self.handoff(World(cards, [pull(501, "t3-factory/t_abc-x", P403)]))
        self.handoff(World(cards, [pull(500, "fix/by-hand", ["pnpm-lock.yaml"])]))

    def test_a_migration_made_on_an_old_beta_is_refused(self):
        self.commit("work", "packages/db/src/migrations/0238_numerous_vermin.sql")
        self.merge_403()
        self.assertIn("newer migration", self.refused(1, self.handoff))
        self.git("work", "merge", "-q", "-m", "m", "origin/beta")
        self.assertIn("0238", self.refused(1, self.handoff))
        self.git("work", "mv", "packages/db/src/migrations/0238_numerous_vermin.sql", "packages/db/src/migrations/0239_numerous_vermin.sql")
        self.git("work", "commit", "-q", "-m", "renumber")
        self.assertIn("holds db-schema", self.handoff())


class Cancel(Case):
    def test_a_failed_second_release_does_not_free_a_started_card(self):
        home = os.path.dirname(self.path)
        con = sqlite3.connect(os.path.join(home, "kanban.db"))
        con.execute("create table tasks (id text, status text, body text, branch_name text)")
        con.execute("create table task_links (parent_id text, child_id text)")
        con.execute("insert into tasks values ('t_a', 'ready', '', ''), ('t_b', 'triage', '', '')")
        con.commit()
        con.close()
        book = r.Book(os.path.join(home, "reservations.db"))
        book.take("t_a", {"db-schema"}, {}, "test")
        book.take("t_b", {"lockfile"}, {}, "test")
        env = {**os.environ, "FACTORY_HOME": home, "FACTORY_BOARD_DB": os.path.join(home, "kanban.db")}
        for card in ("t_a", "t_b"):
            subprocess.run([sys.executable, r.__file__, "cancel", card], env=env, check=True, capture_output=True)
        self.assertEqual(book.holders(), {"db-schema": "t_a"})


class RefreshBase(Case):
    def test_a_failed_fetch_is_a_failure_also_inside_a_condition(self):
        # `f || rc=$?` switches `set -e` off inside f, so a cached old beta looked like a fresh one.
        root = pathlib.Path(self.path).parent
        git = lambda *args: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=root, check=True, capture_output=True)
        git("init", "-q", "--bare", "-b", "beta", "origin.git")
        git("clone", "-q", "origin.git", "base")
        git("-C", "base", "checkout", "-q", "-B", "beta")
        git("-C", "base", "commit", "-q", "--allow-empty", "-m", "x")
        git("-C", "base", "push", "-q", "origin", "beta")
        git("-C", "base", "checkout", "-q", "--detach", "origin/beta")
        lib = pathlib.Path(__file__).with_name("lib.sh")
        script = f"set -euo pipefail; . '{lib}'; rc=0; refresh_base || rc=$?; echo rc=$rc"
        env = {**os.environ, "FACTORY_HOME": str(root), "FACTORY_BASE_DIR": str(root / "base"), "FACTORY_BASE_BRANCH": "beta"}
        call = lambda: subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True).stdout
        self.assertIn("rc=0", call())
        (root / "origin.git").rename(root / "gone.git")
        self.assertRegex(call(), r"rc=[1-9]")


class Board(Case):
    def test_it_reads_a_card_from_the_board_file(self):
        board = os.path.join(os.path.dirname(self.path), "kanban.db")
        con = sqlite3.connect(board)
        con.execute("create table tasks (id text, status text, body text, branch_name text)")
        con.execute("create table task_links (parent_id text, child_id text)")
        con.execute("insert into tasks values ('t_a', 'ready', null, null), ('t_p', 'running', '', ''), ('t_q', 'done', '', '')")
        con.execute("insert into task_links values ('t_p', 't_a'), ('t_q', 't_a')")
        con.commit()
        con.close()
        world = r.World()
        world.board = board
        self.assertEqual(world.card("t_a"), {"status": "ready", "body": "", "branch": "", "waits_for": ["t_p"]})
        self.assertIsNone(world.card("t_b"))


if __name__ == "__main__":
    unittest.main()
