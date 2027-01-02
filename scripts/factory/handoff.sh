#!/usr/bin/env bash
# Last check of a factory worker, before it parks its card for the GitHub factory.
#   handoff.sh      run it in the card's worktree
# Refuses unless the work is committed, pushed, free of conflicts with the base branch, proven by tests
# that really ran on this commit, and in an open pull request. Each error names a step for the worker to do before it runs this again. It does not change the board: Hermes blocks board changes from a worker's shell on
# purpose. The worker parks the card with its kanban_schedule tool, and `factoryctl.sh sync`,
# which runs outside the worker, takes it from there.
set -euo pipefail
# shellcheck source=scripts/factory/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

branch="$(git branch --show-current)"
[[ "$branch" =~ ^t3-factory/(t_[0-9a-f]+)(-|$) ]] || die "'$branch' is not a factory card branch"
card="${BASH_REMATCH[1]}"
[ -z "$(git status --porcelain)" ] || die "uncommitted changes; commit them first"
git fetch --quiet origin
head="$(git rev-parse HEAD)"
[ "$(git rev-parse --verify --quiet "refs/remotes/origin/$branch" || true)" = "$head" ] || die "HEAD is not pushed"
# Being behind the base is fine: it moves with every merge, and the GitHub factory updates the branch.
# A conflict still prints the merged tree; any other failure prints nothing on stdout.
if ! tree="$(git merge-tree --write-tree "origin/$BASE_BRANCH" HEAD 2>/dev/null)"; then
  [ -n "$tree" ] || die "git merge-tree failed (it needs git 2.38 or newer); this is not a conflict, block the card"
  die "this branch conflicts with origin/$BASE_BRANCH; merge it, solve the conflict, re-run the tests and push"
fi
[ "$(git rev-list --count "origin/$BASE_BRANCH..HEAD")" -gt 0 ] || die "the branch has no commits of its own"

IFS=$'\t' read -r number draft pr_head < <(gh pr list -R "$GH_REPO" --head "$branch" --base "$BASE_BRANCH" --state open \
  --json number,isDraft,headRefOid -q '.[0] // empty | [.number, .isDraft, .headRefOid] | @tsv') || true
[ -n "${number:-}" ] || die "no open pull request from $branch into $BASE_BRANCH"
[ "$draft" = "false" ] || die "pull request #$number is a draft"
[ "$pr_head" = "$head" ] || die "pull request #$number shows $pr_head, not $head; wait a few seconds and retry"
# A rejected commit may come back only when CI passed on a rerun and the verdict changed.
if grep -qx "$head" "$FACTORY_HOME/bounced/$card" 2>/dev/null; then
  verdict="$(gh api "repos/$GH_REPO/commits/$head/statuses?per_page=100" --jq '[.[] | select(.context == "agent-review")][0].state // "none"')"
  [ "$verdict" != "failure" ] || die "the reviewer already rejected $head; push a fix first"
fi

# The files that really changed decide, not what the card declared.
reservations handoff "$card" || die "the shared resources of this branch are not free or not current (see the line above)"
FACTORY_HOME="$FACTORY_HOME" FACTORY_BASE_BRANCH="$BASE_BRANCH" python3 "$(dirname "$(readlink -f "$0")")/prove_tests.py" check \
  || die "run the tests of this change on this commit: /root/factory/kit/scripts/factory/prove_tests.py run <test files>"

# With this label a FAIL returns to the worker (three rounds) instead of going to the owner.
# Not `gh pr edit`: older gh versions fail there since GitHub removed classic projects.
gh api -X POST "repos/$GH_REPO/issues/$number/labels" -f 'labels[]=agent-pr' >/dev/null

cat <<EOF
CHECKS PASSED. Now end your run: call the kanban_schedule tool, without "until", with this reason:
WAITING FOR GITHUB: PR #$number, head $head. <what changed, how it was verified, assumptions, risks>
Do not use kanban_request_review, kanban_complete or the hermes command for this.
EOF
