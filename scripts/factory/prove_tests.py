#!/usr/bin/env python3
"""Proof that tests really ran for the commit that is handed off.

  prove_tests.py run <test file>...   run these files and record what was executed
  prove_tests.py check                called by handoff.sh: is the record complete for HEAD?

Why: a test file that cannot start its database once reported "skipped" with exit code 0, and a
worker took that for a pass. Here nothing executed, an unexpected skip, a record of another commit
or no record at all is a refusal. Allowed skips come from allowed-test-skips.json on the BASE
branch, never from the worker's branch. This is the worker's own check; CI still decides.
"""
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time

HOME = pathlib.Path(os.environ.get("FACTORY_HOME", "/root/factory"))
BASE = "origin/" + os.environ.get("FACTORY_BASE_BRANCH", "beta")
ALLOWED = "scripts/factory/allowed-test-skips.json"
CI_ONLY = re.compile(r"^tests/.*\.spec\.tsx?$")  # browser tests: they need a running application
# Some packages name their ordinary unit tests .spec.ts.
TEST = re.compile(r"^(?!tests/.*\.spec\.)(.*\.(test|spec)\.(ts|tsx|mts|js|mjs|cjs)|(.*/)?test_[^/]+\.py)$")
CODE = re.compile(r"^(server|ui|cli|packages|scripts|discord-bridge)/.*\.(ts|tsx|mts|js|mjs|cjs|py|sh|sql)$")
COUNTS = ("selected", "executed", "passed", "failed", "skipped")


class Refused(Exception):
    pass


def git(*args):
    done = subprocess.run(("git",) + args, capture_output=True, text=True)
    if done.returncode:
        raise Refused(f"git {args[0]}: {done.stderr.strip()[:200]}")
    return done.stdout


def runner_of(path):
    """(kind, folder to run it in)."""
    if path.endswith(".py"):
        return "python", "."
    if path.startswith("scripts/") or (os.path.isfile(path) and re.search(r"""(from|require\()\s*["']node:test["']""", pathlib.Path(path).read_text())):
        return "node", "."
    # The root run knows only the packages that vitest.config.ts lists. Others have their own config.
    listed = re.search(r"projects\s*:\s*\[([^\]]*)\]", pathlib.Path("vitest.config.ts").read_text()) if os.path.isfile("vitest.config.ts") else None
    projects = re.findall(r'"([^"]+)"', re.sub(r"//.*", "", listed[1])) if listed else []
    for folder in map(str, pathlib.PurePosixPath(path).parents):
        if folder == "." or folder in projects:
            break
        if os.path.isfile(f"{folder}/vitest.config.ts"):
            return "vitest", folder
    return "vitest", "."


def count(passed=0, failed=0, skipped=()):
    skipped = list(skipped)
    return {"selected": passed + failed + len(skipped), "executed": passed + failed, "passed": passed, "failed": failed,
            "skipped": len(skipped), "skippedTests": skipped}


def read_vitest(report, files, root):
    """Counts per file. A file that vitest did not report, or that failed to load, is a failure."""
    found = {}
    for result in report.get("testResults", []):
        name = os.path.relpath(os.path.realpath(result["name"]), os.path.realpath(root))
        tests = result.get("assertionResults", [])
        failed = sum(test["status"] == "failed" for test in tests)
        counts = count(sum(test["status"] == "passed" for test in tests), failed,
                       [test.get("fullName") or test.get("title", "?") for test in tests if test["status"] not in ("passed", "failed")])
        if result.get("status") == "failed" and not failed:
            counts["failed"] = 1
        found[name] = counts
    return {file: found.get(file, count(failed=1)) for file in files}


def read_tap(text):
    """node --test --test-reporter=tap"""
    number = lambda key: int((re.search(rf"^# {key} (\d+)$", text, re.M) or [0, 0])[1])
    skipped = re.findall(r"^\s*ok \d+ - (.*?) # (?:SKIP|TODO)", text, re.M)
    skipped += ["?"] * max(0, number("skipped") + number("todo") - len(skipped))
    return count(number("pass"), number("fail") + number("cancelled"), skipped)


def read_unittest(text, code):
    ran = re.search(r"^Ran (\d+) tests? in", text, re.M)
    number = lambda key: int((re.search(rf"^(?:OK|FAILED) \(.*?\b{key}=(\d+)", text, re.M) or [0, 0])[1])
    failed, skipped = number("failures") + number("errors"), number("skipped")
    total = int(ran[1]) if ran else 0
    return count(max(0, total - failed - skipped), failed or int(code != 0), ["?"] * skipped)


def execute(files):
    """Runs the files and returns {file: counts}. The exit code of a runner can only make it worse."""
    results, env = {}, {**os.environ, "CI": ""}
    env.pop("PAPERCLIP_SKIP_DB_TESTS", None)
    runners = {file: runner_of(file) for file in files}
    for root in sorted({folder for kind, folder in runners.values() if kind == "vitest"}):
        mine = [file for file in files if runners[file] == ("vitest", root)]
        with tempfile.TemporaryDirectory() as folder:
            report = os.path.join(folder, "report.json")
            local = [os.path.relpath(file, root) for file in mine]
            command = ["npx", "--no-install"] if root == "discord-bridge" else ["pnpm", "exec"]  # the bridge is no workspace package
            done = subprocess.run([*command, "vitest", "run", *local, "--maxWorkers=2", "--reporter=default", "--reporter=json", f"--outputFile.json={report}"],
                                  cwd=root, env=env)
            try:
                found = read_vitest(json.loads(pathlib.Path(report).read_text()), mine, os.getcwd())
            except (OSError, ValueError):
                found = {file: count(failed=1) for file in mine}
            if done.returncode and not any(counts["failed"] for counts in found.values()):
                found = {file: {**counts, "failed": 1} for file, counts in found.items()}
            results.update(found)
    for file in files:
        if runners[file][0] == "node":
            done = subprocess.run(["node", "--test", "--test-reporter=tap", file], capture_output=True, text=True, env=env)
            results[file] = read_tap(done.stdout)
            if done.returncode and not results[file]["failed"]:
                results[file]["failed"] = 1
            print(done.stdout[-1500:])
        elif runners[file][0] == "python":
            done = subprocess.run([sys.executable, file], capture_output=True, text=True, env=env)
            results[file] = read_unittest(done.stderr + done.stdout, done.returncode)
            print((done.stderr + done.stdout)[-1500:])
    return results


def record_path(head):
    return HOME / "evidence" / f"{head}.json"


def run_files(files):
    if git("status", "--porcelain").strip():
        raise Refused("uncommitted changes: commit first, the record belongs to one commit")
    files = sorted({os.path.relpath(file, git("rev-parse", "--show-toplevel").strip()) for file in files})
    for file in files:
        if not TEST.search(file) or not os.path.isfile(file):
            raise Refused(f"{file} is not a test file that can run here")
    head = git("rev-parse", "HEAD").strip()
    results = execute(files)
    if git("rev-parse", "HEAD").strip() != head or git("status", "--porcelain").strip():
        raise Refused("the worktree changed while the tests ran; nothing was recorded")
    path = record_path(head)
    old = json.loads(path.read_text()) if path.exists() else {"revision": head, "files": {}}
    at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    old["files"].update({file: {"runner": " in ".join(runner_of(file)), "at": at, **counts} for file, counts in results.items()})
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(f".{os.getpid()}")
    temporary.write_text(json.dumps(old, indent=1))
    temporary.replace(path)
    for file, counts in results.items():
        print(f"{file}: " + ", ".join(f"{key} {counts[key]}" for key in COUNTS))
    return judge_files(old["files"], allowed_skips())


def allowed_skips():
    try:
        rows = json.loads(git("show", f"{BASE}:{ALLOWED}"))
    except Refused:
        return set()  # the base branch has no list: no skip is allowed
    return {(row["file"], row["test"]) for row in rows if row.get("reason")}


def judge_files(files, allowed):
    problems = []
    for file, counts in sorted(files.items()):
        unexpected = [name for name in counts["skippedTests"] if (file, name) not in allowed]
        if counts["failed"]:
            problems.append(f"{file}: {counts['failed']} failed")
        elif unexpected:
            problems.append(f"{file}: skipped and not allowed: {'; '.join(unexpected)[:200]}")
        elif counts["executed"] == 0 and not counts["skippedTests"]:
            problems.append(f"{file}: no test was executed")
    return problems


def judge(record, head, changed, allowed):
    """Pure. `changed` are the paths that the branch adds or changes. Returns (problems, tests for CI only)."""
    tests = [path for path in changed if TEST.search(path)]
    ci_only = [path for path in changed if CI_ONLY.search(path)]
    if not any(CODE.search(path) for path in changed) and not tests:
        return [], ci_only
    if not record:
        return ["no test record for this commit"], ci_only
    if record.get("revision") != head:
        return [f"the test record belongs to {str(record.get('revision'))[:9]}"], ci_only
    files = record.get("files", {})
    problems = [f"{path}: changed by this branch but not run" for path in tests if path not in files]
    problems += judge_files(files, allowed)
    if not problems and sum(counts["executed"] for counts in files.values()) == 0:
        problems.append("no test was executed")
    return problems, ci_only


def check():
    head = git("rev-parse", "HEAD").strip()
    changed = [path for path in git("diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", f"{BASE}...HEAD").split("\0") if path]
    # A branch that only deletes code still has to run something.
    deleted = [path for path in git("diff", "--name-only", "--no-renames", "--diff-filter=D", "-z", f"{BASE}...HEAD").split("\0") if path and not TEST.search(path)]
    try:
        record = json.loads(record_path(head).read_text())
        problems, ci_only = judge(record, head, changed + deleted, allowed_skips())
    except OSError:
        record = None
        problems, ci_only = judge(None, head, changed + deleted, set())
    except (ValueError, KeyError, TypeError, AttributeError):
        raise Refused("the test record cannot be read; run the tests again") from None
    if problems:
        raise Refused("; ".join(problems))
    totals = {key: sum(counts[key] for counts in record["files"].values()) for key in COUNTS} if record else {}
    print(f"TESTS at {head[:9]}: " + (", ".join(f"{key} {value}" for key, value in totals.items()) if totals else "only files without tests changed")
          + (f". Only CI runs: {', '.join(ci_only)}" if ci_only else ""))


def main(argv):
    try:
        if len(argv) > 2 and argv[1] == "run":
            problems = run_files(argv[2:])
            if problems:
                raise Refused("; ".join(problems))
        elif argv[1:] == ["check"]:
            check()
        else:
            print(__doc__, file=sys.stderr)
            return 2
    except Refused as refused:
        print(f"ERROR: {refused}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
