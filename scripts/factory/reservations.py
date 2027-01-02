#!/usr/bin/env python3
"""Shared resources that only one card may change at a time, for example the next migration number.

  reservations.py admit <card>      before a card starts: take everything it declares, or nothing
  reservations.py handoff <card>    in the card's worktree: compare with the files that really changed
  reservations.py cancel <card>     give back what `admit` took for a card that did not start after all
  reservations.py reconcile         give back what finished, cancelled or crashed cards still hold
  reservations.py list

A card declares with a line `TOUCHES: db-schema, lockfile, workflow:t3-ci.yml` or `TOUCHES: none`.
Without that line the text is searched for hints, and a hint counts as a declaration. Open pull
requests hold what their files touch, also when no card or an older card made them.
Exit 0 ok, 1 refused for good, 75 busy: try again later. Deterministic: no model calls.
"""
import fnmatch
import json
import os
import pathlib
import re
import sqlite3
import subprocess
import sys
import time

# The first match counts. Ordinary source files are not here: cards that change them run side by side.
RESOURCES = (
    ("db-schema", ("packages/db/src/migrations/*", "packages/db/src/schema/*")),
    ("lockfile", ("pnpm-lock.yaml", "pnpm-workspace.yaml", "discord-bridge/package-lock.json")),
    ("test-harness", ("vitest.config.ts", "scripts/run-vitest-stable.mjs", "scripts/*-shard-durations.json", "scripts/general-server-shard.mjs")),
)
HINTS = (
    ("db-schema", r"\bdb:generate\b|\bmigrations?\b(?! (?:guide|plan|notes?)\b)|packages/db/src/schema|\bnew (?:db |database )?(?:table|column)\b"),
    ("lockfile", r"\bpnpm-lock\b|\bnew dependency\b|\badd(?:s|ing)? (?:a |the )?(?:npm )?dependency\b"),
)
NEGATION = re.compile(r"\b(no|not|never|without)\b[^.\n]{0,30}$", re.I)
NAMES = re.compile(r"db-schema|lockfile|test-harness|workflow:[\w.-]+\.ya?ml")
CRASH_SECONDS = 15 * 60
BUSY = 75
FINISHED = {"done", "archived"}


class Refused(Exception):
    def __init__(self, text, code=1):
        super().__init__(text)
        self.code = code


def resources_of(paths):
    found = set()
    for path in paths:
        if path.startswith(".github/workflows/"):
            found.add("workflow:" + path.rsplit("/", 1)[1])
        found.update(name for name, globs in RESOURCES if any(fnmatch.fnmatch(path, glob) for glob in globs))
    return found


def declared(body):
    """(resources, how). Raises Refused when the declaration cannot be read."""
    lines = re.findall(r"^TOUCHES:(.*)$", body or "", re.M)
    if lines:
        words = [word.strip() for line in lines for word in line.split(",") if word.strip()]
        if words == ["none"]:
            return set(), "declared"
        bad = [word for word in words if not NAMES.fullmatch(word)]
        if bad or not words:
            raise Refused(f"the TOUCHES line is not clear ({', '.join(bad) or 'empty'}); use none, db-schema, lockfile, test-harness or workflow:<file>")
        return set(words), "declared"
    found = {name for name, pattern in HINTS for hit in re.finditer(pattern, body or "", re.I)
             if not NEGATION.search(body[:hit.start()])}
    found |= {"workflow:" + name for name in re.findall(r"\.github/workflows/([\w.-]+\.ya?ml)", body or "")}
    return found, "guessed from the text"


class Book:
    """The reservations. One short exclusive transaction per change, so of two admissions one waits for the other."""

    def __init__(self, path, clock=time.time):
        self.db = sqlite3.connect(path, timeout=30, isolation_level=None)
        self.clock = clock
        self.db.execute("create table if not exists held (resource text primary key, card text not null, at real not null, how text not null)")

    def holders(self):
        return {resource: card for resource, card in self.db.execute("select resource, card from held")}

    def rows(self):
        return list(self.db.execute("select resource, card, at, how from held order by resource"))

    def take(self, card, wanted, others, how):
        """All of `wanted` or nothing. `others` is who holds what on GitHub."""
        self.db.execute("begin immediate")
        try:
            held = {**others, **self.holders()}
            busy = {name: held[name] for name in wanted if held.get(name, card) != card}
            if not busy:
                self.db.executemany("insert or ignore into held values (?, ?, ?, ?)", [(name, card, self.clock(), how) for name in sorted(wanted)])
            self.db.execute("commit")
        except BaseException:
            self.db.execute("rollback")
            raise
        if busy:
            raise Refused("; ".join(f"{name} is held by {who}" for name, who in sorted(busy.items())), BUSY)

    def give_back(self, card, older_than=None):
        """Deletes only what this card holds, so a slow caller cannot free the next holder."""
        limit = self.clock() + 1 if older_than is None else older_than
        return self.db.execute("delete from held where card = ? and at < ?", (card, limit)).rowcount


class World:
    def __init__(self):
        root = os.environ.get("FACTORY_HERMES_ROOT", "/root/.hermes")
        board = os.environ.get("FACTORY_BOARD", "big-bang-coding-merge-ppclip-and-gemini-todo")
        self.board = os.environ.get("FACTORY_BOARD_DB", f"{root}/kanban/boards/{board}/kanban.db")
        self.repo = os.environ.get("FACTORY_GH_REPO", "tetracilin/test_ai_todo")
        self.base = os.environ.get("FACTORY_BASE_BRANCH", "beta")

    def card(self, card):
        con = sqlite3.connect(f"file:{self.board}?mode=ro", uri=True, timeout=10)
        try:
            row = con.execute("select status, body, branch_name from tasks where id = ?", (card,)).fetchone()
            waits_for = [parent for parent, in con.execute(
                "select t.id from task_links l join tasks t on t.id = l.parent_id where l.child_id = ? and t.status not in ('done', 'archived')", (card,))]
        finally:
            con.close()
        return {"status": row[0], "body": row[1] or "", "branch": row[2] or "", "waits_for": waits_for} if row else None

    def pulls(self):
        """Open pull requests into the base with all their files. Raises when GitHub cannot be read completely."""
        rows = json.loads(run("gh", "pr", "list", "-R", self.repo, "--base", self.base, "--state", "open", "--limit", "100",
                              "--json", "number,headRefName,changedFiles,files"))
        if len(rows) == 100:
            raise RuntimeError("100 or more open pull requests")
        for pull in rows:
            files = [item["path"] for item in pull["files"]]
            if len(files) < pull["changedFiles"]:
                files = run("gh", "api", f"repos/{self.repo}/pulls/{pull['number']}/files?per_page=100", "--paginate", "--jq", ".[].filename").split("\n")
            pull["paths"] = [path for path in files if path]
        return rows


def run(*cmd):
    done = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if done.returncode:
        raise RuntimeError(f"{' '.join(cmd[:3])}: {(done.stderr or done.stdout).strip()[:200]}")
    return done.stdout


def owner_of(pull):
    match = re.match(r"t3-factory/(t_[0-9a-f]+)", pull["headRefName"])
    return match[1] if match else f"PR #{pull['number']}"


def on_github(pulls):
    return {name: owner_of(pull) for pull in sorted(pulls, key=lambda pull: -pull["number"]) for name in resources_of(pull["paths"])}


def reconcile(book, world, pulls):
    """Frees what nobody uses. A card that runs, waits or has an open pull request keeps its resources."""
    with_pull, freed = {owner_of(pull) for pull in pulls}, []
    for card in sorted(set(book.holders().values())):
        found = world.card(card)
        if card in with_pull:
            continue
        # A card in triage or without a row was never started, or its admission crashed half way.
        never_started = found is None or found["status"] == "triage"
        if never_started and book.give_back(card, older_than=book.clock() - CRASH_SECONDS):
            freed.append((card, "never started"))
        elif found and found["status"] in FINISHED and book.give_back(card):
            freed.append((card, found["status"]))
    return freed


def admit(book, world, card):
    found = world.card(card)
    if not found:
        raise Refused("no such card")
    wanted, how = declared(found["body"])
    if not wanted:
        return f"{card} needs no shared resource ({how})"
    if found["waits_for"]:
        # It would hold the resource while it waits, and the card it waits for may need the same one.
        raise Refused(f"needs {', '.join(sorted(wanted))} ({how}) but waits for {', '.join(found['waits_for'])}; release it after that", BUSY)
    pulls = world.pulls()
    reconcile(book, world, pulls)
    book.take(card, wanted, on_github(pulls), how)
    return f"{card} reserved {', '.join(sorted(wanted))} ({how})"


def handoff(book, world, card, git):
    git("fetch", "--quiet", "origin", f"+refs/heads/{world.base}:refs/remotes/origin/{world.base}")
    base = f"origin/{world.base}"
    paths = [path for path in git("diff", "--name-only", "--no-renames", "-z", f"{base}...HEAD").split("\0") if path]
    used = resources_of(paths)
    if not used:
        return f"{card} changed no shared resource"
    pulls = world.pulls()
    # A pull request without a card knows no reservations, so it can appear after this card reserved.
    # Pull requests of other cards are refused at their own hand-off; if both gave way, neither could finish.
    rivals = {name: who for name, who in on_github([pull for pull in pulls if owner_of(pull).startswith("PR #")]).items() if name in used}
    if rivals:
        raise Refused("; ".join(f"{name} is also changed by {who}" for name, who in sorted(rivals.items())) + "; wait until it is merged, or block the card", BUSY)
    late = used - {name for name, holder in book.holders().items() if holder == card}
    if late:
        reconcile(book, world, pulls)
        try:
            book.take(card, late, on_github([pull for pull in pulls if owner_of(pull) != card]), "found at handoff")
        except Refused as busy:
            raise Refused(f"{busy}. This change was not declared with TOUCHES; wait until the other one is merged, or block the card", BUSY) from None
    if any(path.startswith("packages/db/src/migrations/") for path in paths):
        check_migrations(git, base, paths)
    return f"{card} holds {', '.join(sorted(used))}" + (f" (not declared before: {', '.join(sorted(late))})" if late else "")


def check_migrations(git, base, paths):
    folder = "packages/db/src/migrations/"
    newest = git("log", "-1", "--format=%H", base, "--", folder).strip()
    if newest and git("merge-base", newest, "HEAD").strip() != newest:
        raise Refused(f"{base} has a newer migration. Merge {base}, delete your migration, run `pnpm db:generate` again")
    there = set(git("ls-tree", "-r", "--name-only", base, "--", folder).split("\n"))
    number = lambda path: re.match(r"(\d{4})_", path.rsplit("/", 1)[1])
    taken = {number(path)[1] for path in there if path.endswith(".sql") and number(path)}
    mine = [path for path in paths if path.endswith(".sql") and path not in there and number(path)]
    numbers = [number(path)[1] for path in mine]
    again = sorted(set(numbers) & taken | {value for value in numbers if numbers.count(value) > 1})
    if again:
        raise Refused(f"migration number {', '.join(again)} exists already; generate it again on top of {base}")


def main(argv):
    if len(argv) not in (2, 3) or argv[1] not in ("admit", "handoff", "cancel", "reconcile", "list"):
        print(__doc__, file=sys.stderr)
        return 2
    command, card = argv[1], argv[2] if len(argv) == 3 else None
    if (command in ("admit", "handoff", "cancel")) != bool(card):
        print(__doc__, file=sys.stderr)
        return 2
    home = pathlib.Path(os.environ.get("FACTORY_HOME", "/root/factory"))
    home.mkdir(parents=True, exist_ok=True)
    book, world = Book(home / "reservations.db"), World()
    try:
        if command == "admit":
            print(admit(book, world, card))
        elif command == "handoff":
            print(handoff(book, world, card, lambda *args: run("git", *args)))
        elif command == "cancel":
            found = world.card(card)
            # A card that started keeps what it has: a second `release` of it fails, and then comes here.
            started = found is not None and found["status"] != "triage"
            print(f"{card} keeps its resources, it has started" if started else f"{card} gave back {book.give_back(card)}")
        elif command == "reconcile":
            for name, why in reconcile(book, world, world.pulls()):
                print(f"{name}\tfreed\t{why}")
        else:
            for resource, holder, at, how in book.rows():
                print(f"{resource}\t{holder}\t{time.strftime('%FT%TZ', time.gmtime(at))}\t{how}")
    except Refused as refused:
        print(f"{'WAITS' if refused.code == BUSY else 'REFUSED'} {card}: {refused}", file=sys.stderr)
        return refused.code
    except (RuntimeError, sqlite3.Error, subprocess.TimeoutExpired, ValueError) as error:
        print(f"REFUSED {card or ''}: shared resources could not be checked: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
