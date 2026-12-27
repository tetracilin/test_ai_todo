#!/usr/bin/env bash
# Last step of a factory worker: hand the finished card to the GitHub factory.
#   handoff.sh "<what changed, how it was verified, assumptions, risks>"
# Refuses unless the work is committed, pushed, up to date with the base branch and in an open
# pull request. Then it parks the card in `review`, assigned to the name `github-factory`. No
# Hermes profile has that name, so no second worker starts. factoryctl.sh sync finishes the card.
set -euo pipefail
# shellcheck source=scripts/factory/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

[ $# -eq 1 ] && [ -n "$1" ] || die 'usage: handoff.sh "<summary>"'
[ -n "${HERMES_KANBAN_TASK:-}" ] || die "HERMES_KANBAN_TASK is not set; only a kanban worker runs this"
cd "${HERMES_KANBAN_WORKSPACE:?}"

branch="$(git branch --show-current)"
[ "$branch" = "${HERMES_KANBAN_BRANCH:?}" ] || die "on branch '$branch', expected '$HERMES_KANBAN_BRANCH'"
[ -z "$(git status --porcelain)" ] || die "uncommitted changes; commit them first"
git fetch --quiet origin
head="$(git rev-parse HEAD)"
[ "$(git rev-parse --verify --quiet "refs/remotes/origin/$branch" || true)" = "$head" ] || die "HEAD is not pushed"
git merge-base --is-ancestor "origin/$BASE_BRANCH" HEAD || die "merge origin/$BASE_BRANCH, re-run the tests and push first"
[ "$(git rev-list --count "origin/$BASE_BRANCH..HEAD")" -gt 0 ] || die "the branch has no commits of its own"

IFS=$'\t' read -r number state draft pr_head < <(gh pr list -R "$GH_REPO" --head "$branch" --base "$BASE_BRANCH" --state open \
  --json number,state,isDraft,headRefOid -q '.[0] // empty | [.number, .state, .isDraft, .headRefOid] | @tsv') || true
[ -n "${number:-}" ] || die "no open pull request from $branch into $BASE_BRANCH"
[ "$draft" = "false" ] || die "pull request #$number is a draft"
[ "$pr_head" = "$head" ] || die "pull request #$number shows $pr_head, not $head; wait a few seconds and retry"
if grep -qx "$head" "$FACTORY_HOME/bounced/$HERMES_KANBAN_TASK" 2>/dev/null; then
  die "the reviewer already rejected $head; push a fix first"
fi

# With this label a FAIL returns to the worker (three rounds) instead of going to the owner.
gh pr edit "$number" -R "$GH_REPO" --add-label agent-pr >/dev/null
hermes kanban request-review "$HERMES_KANBAN_TASK" --reviewer "$REVIEWER" --summary "PR #$number, head $head. $1"
echo "Handed over. The card is no longer yours: call no other kanban tool, reply with one line and stop."
