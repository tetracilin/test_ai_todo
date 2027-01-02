"""Tests for prove_tests.py. Run: python3 scripts/factory/test_prove_tests.py"""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).with_name("prove_tests.py")
import prove_tests as te

HEAD = "a" * 40
T = "server/src/x.test.ts"


def record(files, head=HEAD):
    return {"revision": head, "files": files}


class Judge(unittest.TestCase):
    def problems(self, rec, changed=(T, "server/src/x.ts"), allowed=()):
        return te.judge(rec, HEAD, list(changed), set(allowed))[0]

    def test_executed_and_passed(self):
        self.assertEqual(self.problems(record({T: te.count(3)})), [])

    def test_everything_that_is_not_a_pass(self):
        for rec, text in (
            (None, "no test record"), (record({T: te.count(3)}, "b" * 40), "belongs to"), (record({}), "not run"),
            (record({"server/src/other.test.ts": te.count(1)}), "not run"), (record({T: te.count()}), "no test was executed"),
            (record({T: te.count(2, 1)}), "1 failed"), (record({T: te.count(0, 0, ["db works"])}), "skipped and not allowed"),
            (record({T: te.count(5, 0, ["db works"])}), "skipped and not allowed"),
        ):
            self.assertIn(text, "; ".join(self.problems(rec)))

    def test_a_skip_is_allowed_by_name_only(self):
        rec = record({T: te.count(5, 0, ["only on macOS"])})
        self.assertEqual(self.problems(rec, allowed=[(T, "only on macOS")]), [])
        self.assertTrue(self.problems(rec, allowed=[(T, "another")]))
        # Allowed skips alone still execute nothing.
        self.assertEqual(self.problems(record({T: te.count(0, 0, ["only on macOS"])}), allowed=[(T, "only on macOS")]), ["no test was executed"])

    def test_code_without_a_changed_test_still_needs_an_executed_one(self):
        self.assertTrue(self.problems(None, ["server/src/x.ts"]))
        self.assertEqual(self.problems(record({T: te.count(1)}), ["server/src/x.ts"]), [])

    def test_documents_need_none_and_browser_tests_are_named(self):
        self.assertEqual(te.judge(None, HEAD, ["docs/a.md", "backlog.md"], set()), ([], []))
        self.assertEqual(te.judge(record({T: te.count(1)}), HEAD, ["ui/src/a.tsx", "tests/e2e/a.spec.ts"], set()), ([], ["tests/e2e/a.spec.ts"]))


class Runners(unittest.TestCase):
    """Which command runs a file. Checked against the files of this repository."""

    def setUp(self):
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(SCRIPT.parents[2])

    def test_each_kind(self):
        for file, runner in (
            ("server/src/__tests__/health.test.ts", ("vitest", ".")), ("packages/db/src/client.test.ts", ("vitest", ".")),
            ("packages/adapter-utils/src/new.test.ts", ("vitest", ".")), ("discord-bridge/src/config.test.ts", ("vitest", "discord-bridge")),
            ("packages/plugins/plugin-workspace-diff/tests/diff-model.spec.ts", ("vitest", ".")), ("packages/mcp-server/src/new.test.ts", ("vitest", ".")),
            ("packages/plugins/paperclip-plugin-fake-sandbox/src/plugin.test.ts", ("vitest", "packages/plugins/paperclip-plugin-fake-sandbox")),
            ("packages/plugins/sandbox-providers/daytona/src/new.test.ts", ("vitest", "packages/plugins/sandbox-providers/daytona")),
            ("scripts/__tests__/already-tested.test.mjs", ("node", ".")), ("tests/e2e/hermes-gateway-fixture.test.mjs", ("node", ".")),
            ("tests/e2e/smoke-lab-routine-classifier.test.mts", ("node", ".")), ("scripts/factory/test_card_sync.py", ("python", ".")),
        ):
            self.assertEqual(te.runner_of(file), runner, file)

    def test_a_unit_spec_needs_its_own_record_and_only_browser_specs_are_left_to_ci(self):
        spec = "packages/plugins/plugin-workspace-diff/tests/diff-model.spec.ts"
        self.assertEqual(te.judge(record({T: te.count(1)}), HEAD, [spec], set())[0], [f"{spec}: changed by this branch but not run"])
        self.assertEqual(te.judge(record({spec: te.count(1)}), HEAD, [spec], set()), ([], []))
        for browser in ("tests/e2e/a.spec.ts", "tests/perf/issue-detail/issue-detail.perf.spec.ts", "tests/storybook-visual/a.spec.ts"):
            self.assertEqual(te.judge(record({T: te.count(1)}), HEAD, [browser, "ui/src/a.tsx"], set()), ([], [browser]))


class Readers(unittest.TestCase):
    def test_vitest(self):
        report = {"testResults": [
            {"name": "/r/a.test.ts", "status": "passed", "assertionResults": [{"status": "passed"}, {"status": "pending", "fullName": "db works"}]},
            {"name": "/r/b.test.ts", "status": "failed", "assertionResults": []}]}
        found = te.read_vitest(report, ["a.test.ts", "b.test.ts", "c.test.ts"], "/r")
        self.assertEqual((found["a.test.ts"]["executed"], found["a.test.ts"]["skippedTests"]), (1, ["db works"]))
        self.assertEqual(found["b.test.ts"]["failed"], 1, "a file that does not load")
        self.assertEqual(found["c.test.ts"]["failed"], 1, "a file that was not reported")

    def test_node_and_python(self):
        tap = te.read_tap("ok 1 - a\nok 2 - b # SKIP later\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n")
        self.assertEqual((tap["executed"], tap["skippedTests"]), (1, ["b"]))
        self.assertEqual(te.read_unittest("Ran 5 tests in 0.1s\n\nOK (skipped=2)\n", 0)["executed"], 3)
        self.assertEqual(te.read_unittest("Ran 5 tests in 0.1s\n\nFAILED (failures=1, errors=1)\n", 1)["failed"], 2)
        self.assertEqual(te.read_unittest("ImportError", 1)["failed"], 1)
        self.assertEqual(te.read_unittest("", 0)["executed"], 0)


class EndToEnd(unittest.TestCase):
    """The real command in a real repository."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        self.env = {**os.environ, "FACTORY_HOME": str(self.root / "home"), "FACTORY_BASE_BRANCH": "beta"}
        (self.root / "work").mkdir()
        self.git("init", "-q")
        self.write("README.md", "x")
        self.write(te.ALLOWED, json.dumps([{"file": "scripts/a.test.mjs", "test": "old", "reason": "needs macOS"}]))
        self.commit()
        self.git("update-ref", "refs/remotes/origin/beta", "HEAD")

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=self.root / "work", check=True, capture_output=True)

    def write(self, path, text):
        file = self.root / "work" / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "x")

    def call(self, *args):
        done = subprocess.run([sys.executable, str(SCRIPT), *args], cwd=self.root / "work", env=self.env, capture_output=True, text=True)
        return done.returncode, done.stdout + done.stderr

    def test_the_whole_way(self):
        one = 'import test from "node:test";\ntest("works", () => {});\n'
        self.write("scripts/a.mjs", "export {};\n")
        self.write("scripts/a.test.mjs", one)
        self.assertIn("commit first", self.call("run", "scripts/a.test.mjs")[1])
        self.commit()
        self.assertIn("no test record", self.call("check")[1])
        self.assertEqual(self.call("run", "scripts/a.test.mjs")[0], 0)
        code, out = self.call("check")
        self.assertEqual(code, 0, out)
        self.assertIn("executed 1, passed 1, failed 0, skipped 0", out)
        # A new commit makes the record stale.
        self.write("scripts/a.test.mjs", one + 'test("old", { skip: true }, () => {});\n')
        self.commit()
        self.assertIn("no test record", self.call("check")[1])
        self.assertEqual(self.call("run", "scripts/a.test.mjs")[0], 0, "allowed on the base branch")
        # The worker's own list does not count.
        self.write("scripts/a.test.mjs", one + 'test("new", { skip: true }, () => {});\n')
        self.write(te.ALLOWED, json.dumps([{"file": "scripts/a.test.mjs", "test": "new", "reason": "please"}]))
        self.commit()
        self.assertIn("skipped and not allowed: new", self.call("run", "scripts/a.test.mjs")[1])
        self.assertEqual(self.call("check")[0], 1)

    def test_a_broken_record_is_refused(self):
        self.write("scripts/a.mjs", "export {};\n")
        self.commit()
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.root / "work", capture_output=True, text=True).stdout.strip()
        (self.root / "home/evidence").mkdir(parents=True)
        for text in ("{", "[]", json.dumps({"revision": head, "files": {"x": {}}})):
            (self.root / "home/evidence" / f"{head}.json").write_text(text)
            code, out = self.call("check")
            self.assertEqual(code, 1, out)
            self.assertIn("ERROR", out)


if __name__ == "__main__":
    unittest.main()
