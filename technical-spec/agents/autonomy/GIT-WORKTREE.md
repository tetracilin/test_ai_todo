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
| Review | the GitHub workflow `t3-agent-review`, on the exact commit of the pull request |
| Switch auto-merge on | the factory app, after the independent review passes. Never a worker. |
| Move the card after the review | `scripts/factory/factoryctl.sh sync`: merged → done, failed → back to the worker |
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

## The review

The workflow `t3-agent-review` reviews every pull request into `beta` after CI is green, and posts the
status `agent-review`. It also posts success, without a review, when a pull request is held or
automation is off; such a pull request is not merged automatically.

A status belongs to one commit. A new commit has no status, so it cannot merge until it is reviewed
again. When only the base branch was merged in, the workflow carries the earlier PASS forward.

`scripts/factory/qa-review.sh` can post a second status, `t3-qa-review`. It is not in use.

## Janitor (deterministic — not an LLM)

`scripts/factory/janitor-worktrees.sh` prints one line per worktree and changes nothing. It marks a
worktree `REMOVE` only when all of these are true:

1. Its PR is **merged** (`gh pr view <branch> --json state` = MERGED — not
   `git branch --merged`; squash merges fool it), at least 3 days ago.
2. The PR's last commit is the worktree's commit, the worktree is clean, and nothing is unpushed.

Everything else is **kept**, with the reason. Deletion needs `--apply`, which only the owner runs.
