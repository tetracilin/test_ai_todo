#!/usr/bin/env bash
# Lists every git worktree and the action the janitor would take. DRY RUN by default.
#   janitor-worktrees.sh            print the list, change nothing
#   janitor-worktrees.sh --apply    also remove the worktrees marked REMOVE (owner only)
# Output is tab-separated: action, reason, branch, PR state, dirty files, unpushed commits, path.
# REMOVE needs all of: PR merged at least MIN_AGE_DAYS ago, the PR's last commit is this
# worktree's commit, clean tree, nothing unpushed. Remote branches are never deleted here.
# GitHub deletes a merged PR's branch, so its commits then look unpushed. When the worktree's
# commit is exactly the merged PR's last commit, GitHub still keeps it (refs/pull/N/head):
# that counts as pushed, and the local branch is removed with -D because a squash merge
# never looks merged to git.
set -euo pipefail
# shellcheck source=scripts/factory/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

APPLY=0
case "${1:-}" in
  "") ;;
  --apply) APPLY=1 ;;
  *) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
MIN_AGE_DAYS="${MIN_AGE_DAYS:-3}"
export GIT_OPTIONAL_LOCKS=0

remove=0 keep=0
printf 'action\treason\tbranch\tpr\tdirty\tunpushed\tpath\n'

while IFS=$'\t' read -r path head branch; do
  pr="-" dirty="-" unpushed="-" action="KEEP" reason=""

  if [ "$path" = "$REPO_DIR" ]; then reason="main checkout"
  elif [ "$path" = "$BASE_DIR" ]; then reason="factory base folder"
  elif [ ! -d "$path" ]; then reason="folder is already gone (git worktree prune)"
  elif [ "$branch" = "-" ]; then reason="no branch (detached)"
  else
    if lines="$(timeout 120 git -C "$path" status --porcelain 2>/dev/null)"; then
      dirty="$(printf '%s' "$lines" | grep -c '' || true)"
    else
      dirty="?"
    fi
    unpushed="$(git -C "$path" rev-list --count HEAD --not --remotes 2>/dev/null || echo '?')"
    info="$(gh pr view "$branch" -R "$GH_REPO" --json number,state,mergedAt,headRefOid \
      -q '[.number, .state, (.mergedAt // "-"), .headRefOid] | @tsv' 2>/dev/null || true)"
    number="" state="" merged_at="" pr_head=""
    if [ -n "$info" ]; then
      IFS=$'\t' read -r number state merged_at pr_head <<< "$info"
      pr="#$number $state"
    else
      pr="none"
    fi

    if [ "$dirty" = "?" ] || [ "$unpushed" = "?" ]; then reason="git could not be read"
    elif [ "$dirty" != "0" ]; then reason="uncommitted changes"
    elif [ "$unpushed" != "0" ] && ! { [ "$state" = "MERGED" ] && [ "$pr_head" = "$head" ]; }; then reason="commits that exist only here"
    elif [ -z "$info" ]; then reason="no pull request found"
    elif [ "$state" != "MERGED" ]; then reason="pull request is $state"
    elif [ "$pr_head" != "$head" ]; then reason="commit differs from the merged pull request"
    elif [ "$(date -d "$merged_at" +%s)" -gt "$(date -d "-$MIN_AGE_DAYS days" +%s)" ]; then reason="merged less than $MIN_AGE_DAYS days ago"
    elif [ "$unpushed" != "0" ]; then action="REMOVE" reason="merged, clean, kept by GitHub as the PR head"
    else action="REMOVE" reason="merged, clean, pushed"
    fi
  fi

  if [ "$action" = "REMOVE" ]; then remove=$((remove + 1)); else keep=$((keep + 1)); fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$action" "$reason" "$branch" "$pr" "$dirty" "$unpushed" "$path"

  if [ "$APPLY" = 1 ] && [ "$action" = "REMOVE" ]; then
    # No --force: git itself refuses when the worktree has changes. -D only for a branch whose
    # commit is the merged PR head on GitHub (checked above); otherwise -d.
    del=-d; [ "$unpushed" != "0" ] && del=-D
    if git -C "$REPO_DIR" worktree remove "$path"; then
      git -C "$REPO_DIR" branch "$del" "$branch" >/dev/null || echo "worktree removed, branch kept: $branch" >&2
    else
      echo "kept after all: $path" >&2
    fi
  fi
done < <(git -C "$REPO_DIR" worktree list --porcelain | awk '
  /^worktree /{path=substr($0,10); head=""; branch="-"}
  /^HEAD /{head=$2}
  /^branch /{branch=substr($0,8); sub("refs/heads/","",branch)}
  /^$/{if(path!="") print path "\t" head "\t" branch; path=""}
  END{if(path!="") print path "\t" head "\t" branch}')

if [ "$APPLY" = 1 ]; then mode="APPLIED"; else mode="DRY RUN, nothing changed"; fi
echo "summary: $remove would be removed, $keep kept ($mode)" >&2
