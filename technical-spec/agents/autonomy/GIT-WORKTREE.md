# Git worktree rules for factory agents

Plain-language model: the repo is one book. A **worktree** is a private photocopy of the
book in its own folder, on its own **branch** (a named line of edits). Many agents can
each edit their own copy at the same time without touching each other. Nobody edits the
original folder `/root/projects/t3-paperclip-Aitodo` directly.

## Who owns what

| Job | Owner |
|---|---|
| Create the worktree + branch for a card | **Hermes kanban dispatcher** (card created with `--project t3-factory --workspace worktree`). Agents never create, move or delete worktrees. |
| Keep the starting point fresh | `scripts/factory/factoryctl.sh tick` moves `/root/projects/t3-factory-base` to the newest `origin/beta`. New cards branch from that folder. |
| Edit, commit, push the card branch | the assigned worker, inside `$HERMES_KANBAN_WORKSPACE` only |
| Review | reviewer, in a **read-only detached** copy of the exact SHA |
| Switch auto-merge on | the factory app, after the independent review passes. Never a worker. |
| Merge to `beta` | GitHub auto-merge, after every required check passes |
| Remove finished worktrees | the janitor (below), never a coding agent |

## Worker prompt — paste verbatim

```
GIT CONTRACT
BASE=beta   # every card branch starts from and merges into origin/beta. Never main.
You work only in $HERMES_KANBAN_WORKSPACE on branch $HERMES_KANBAN_BRANCH.

START OF SESSION
  cd "$HERMES_KANBAN_WORKSPACE"
  git status --short --branch        # must show ## $HERMES_KANBAN_BRANCH
  git fetch origin --prune
  If the branch already has commits of its own, you are RESUMING: read PROGRESS.md and git log first.
  If it has none: git merge --ff-only origin/$BASE
  If `git status` shows changes you did not make and PROGRESS.md does not explain them:
  do NOT delete them — commit them as "wip: recovered uncommitted work", push, continue.
  F=$(git rev-parse --git-path info/exclude); mkdir -p "$(dirname "$F")"
  grep -qx 'PROGRESS.md' "$F" 2>/dev/null || echo 'PROGRESS.md' >> "$F"

WHILE WORKING
  Commit after each verified step (small commits):
    git add -A -- . ':(exclude)**/node_modules/**' ':(exclude)**/dist/**' \
       ':(exclude)**/backups/**' ':(exclude)**/*.dump' ':(exclude)data/**'
    git diff --cached --stat           # a .sql file is allowed only in packages/db/src/migrations/
    git commit -m "<type>(<scope>): <what changed>"     # type = feat|fix|test|refactor|docs|chore|wip
    git push -u origin "$HERMES_KANBAN_BRANCH"

BEFORE HANDING TO REVIEW
  git fetch origin
  git merge --no-edit origin/$BASE        # merge, not rebase: never rewrites pushed history, no force-push needed
    - conflict in files you changed and the fix is obvious → resolve, `git add`, `git commit --no-edit`
    - otherwise → `git merge --abort`, comment "CONFLICT: <files>", block the card. Do not guess.
  Re-run typecheck + tests after the merge.
  git push origin "$HERMES_KANBAN_BRANCH"
  gh pr create --base "$BASE" --head "$HERMES_KANBAN_BRANCH" \
     --title "<type>(<scope>): <card title>" --body-file <filled-in PR template>  (skip if a PR exists: gh pr view)
  Do NOT run gh pr merge. The factory app switches auto-merge on after the review passes.
  Verify, and paste both outputs into the card:
    git status --porcelain                                   → (empty)
    git rev-list --count HEAD --not --remotes               → 0

NEVER
  checkout/commit/push main, develop or beta · any push --force / --force-with-lease · rebase of pushed commits
  reset --hard · clean -fdx · branch -D · worktree add/remove/prune · stash (leaves invisible work)
  edit files outside $HERMES_KANBAN_WORKSPACE · commit node_modules, dist, data/, .env*, dumps
If any rule blocks you, call kanban_block(reason=…) — never complete with a dirty or unpushed tree.
```

## Reviewer prompt — paste verbatim

```
Review the exact SHA, never the author's summary.
  SHA=$(gh pr view <PR> --json headRefOid -q .headRefOid)
  Work in a read-only copy: the dispatcher's worktree for your review card, then
  git fetch origin && git checkout --detach "$SHA"
Do not commit or push. If you need a change, request it; do not write it.
A new commit on the PR invalidates your verdict — re-review the new SHA.
When you finish, return the worktree to its branch: git checkout "$HERMES_KANBAN_BRANCH"
```

## The two review statuses

| Status | Posted by | Meaning |
|---|---|---|
| `agent-review` | the workflow `t3-agent-review` | Independent reviewer in GitHub Actions. It also posts success, without a review, when a pull request is held or automation is off. |
| `t3-qa-review` | the Hermes profile `t3-qa`, through `scripts/factory/qa-review.sh` | t3-qa re-ran the acceptance criteria on this exact commit. |

A status belongs to one commit. A new commit has no status, so it cannot merge until it is
reviewed again. One exception: when only the base branch was merged in and the change itself is
identical (same `git patch-id`), `qa-review.sh carry` copies the earlier PASS to the new commit.

## Janitor (deterministic — not an LLM)

`scripts/factory/janitor-worktrees.sh` prints one line per worktree and changes nothing. It marks a
worktree `REMOVE` only when all of these are true:

1. Its PR is **merged** (`gh pr view <branch> --json state` = MERGED — not
   `git branch --merged`; squash merges fool it), at least 3 days ago.
2. The PR's last commit is the worktree's commit, the worktree is clean, and nothing is unpushed.

Everything else is **kept**, with the reason. Deletion needs `--apply`, which only the owner runs.
