#!/usr/bin/env bash
# Posts the commit status `t3-qa-review`. Only the Hermes profile t3-qa runs this.
#   qa-review.sh pass <pr> <reviewed-sha> "<one line>"
#   qa-review.sh fail <pr> <reviewed-sha> "<one line>"
#   qa-review.sh carry     copy a PASS to a newer commit when only the base branch was merged in
#
# It needs its own GitHub identity: the file named by T3_QA_TOKEN_FILE holds a token that the
# developer profiles cannot read. Without that file the script refuses to post anything.
# The name differs from `agent-review` on purpose: the workflow t3-agent-review owns that one.
set -euo pipefail
# shellcheck source=scripts/factory/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

CONTEXT="t3-qa-review"
TOKEN_FILE="${T3_QA_TOKEN_FILE:-$HERMES_ROOT/profiles/t3-qa/t3-qa-github-token}"

[ -s "$TOKEN_FILE" ] || die "no t3-qa token at $TOKEN_FILE; no status was posted"
GH_TOKEN="$(cat "$TOKEN_FILE")"
export GH_TOKEN
unset GITHUB_TOKEN

pr_field() { gh pr view "$1" -R "$GH_REPO" --json "$2" -q ".$2"; }

# Identifies the change itself, without the base branch and without commit ids.
patch_id() { gh pr diff "$1" -R "$GH_REPO" | git patch-id --stable | cut -c1-16 | sort | sha256sum | cut -c1-16; }

post() {
  local sha="$1" state="$2" text="$3"
  gh api -X POST "repos/$GH_REPO/statuses/$sha" -f state="$state" -f context="$CONTEXT" \
    -f description="${text:0:139}" --jq '.state + " " + .context'
}

verdict() {
  local state="$1" pr="$2" sha="$3" text="$4" now id
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "give the full 40-character commit id you reviewed"
  [ "$(pr_field "$pr" state)" = "OPEN" ] || die "pull request #$pr is not open"
  now="$(pr_field "$pr" headRefOid)"
  [ "$now" = "$sha" ] || die "pull request #$pr moved to $now; review that commit"
  id="$(patch_id "$pr")"
  [ "$(pr_field "$pr" headRefOid)" = "$sha" ] || die "pull request #$pr moved while posting; review again"
  post "$sha" "$state" "patch=$id $text"
}

carry() {
  local pr sha base id commit line
  gh pr list -R "$GH_REPO" --base "$BASE_BRANCH" --state open --limit 50 --json number,headRefOid \
    -q '.[] | [.number, .headRefOid] | @tsv' | while IFS=$'\t' read -r pr sha; do
    base="$(gh api "repos/$GH_REPO/commits/$sha/statuses" --jq "[.[] | select(.context == \"$CONTEXT\")] | length")"
    [ "$base" = "0" ] || continue
    id="$(patch_id "$pr")"
    # The newest earlier commit that carries a verdict decides. A FAIL is never skipped over.
    for commit in $(gh api "repos/$GH_REPO/pulls/$pr/commits" --paginate --jq '.[].sha' | tac); do
      line="$(gh api "repos/$GH_REPO/commits/$commit/statuses" \
        --jq "[.[] | select(.context == \"$CONTEXT\")][0] | if . then .state + \" \" + .description else empty end")"
      [ -n "$line" ] || continue
      case "$line" in
        "success patch=$id "*) echo "#$pr $(post "$sha" success "patch=$id carried from ${commit:0:9}: same change")" ;;
        *) echo "#$pr needs a new review" ;;
      esac
      break
    done
  done
}

case "${1:-}" in
  pass) [ $# -eq 4 ] || die "usage: qa-review.sh pass <pr> <sha> <text>"; verdict success "$2" "$3" "$4" ;;
  fail) [ $# -eq 4 ] || die "usage: qa-review.sh fail <pr> <sha> <text>"; verdict failure "$2" "$3" "$4" ;;
  carry) carry ;;
  *) sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
