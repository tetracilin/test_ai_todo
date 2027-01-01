#!/usr/bin/env bash
# Builds the factory dashboard and delivers reports over SFTP. Deterministic: no model calls.
#   report-push.sh                    build "00 Factory Dashboard.md", then deliver everything queued
#   report-push.sh --file <path>      queue this file, then deliver everything queued
#
# Private settings live in $FACTORY_HOME/report.env (never in this public repository):
#   REPORT_HOST, REPORT_USER, REPORT_KEY   SSH target and key file
#   REPORT_DIR                             absolute target folder, forward slashes
# Without that file the reports stay in $FACTORY_HOME/report-outbox and the script exits 0.
#
# Safety: writes only plain file names inside REPORT_DIR, through "<name>.tmp" and a rename. If the
# target changed since the last delivery (someone edited it), writes "<name> (morty <date>).md".
# A file counts as delivered only after it was read back and its sha256 matched.
set -euo pipefail
# shellcheck source=scripts/factory/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

OUTBOX="$FACTORY_HOME/report-outbox"
SENT="$FACTORY_HOME/report-sent"
mkdir -p "$OUTBOX" "$SENT"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

sha() { sha256sum "$1" | cut -d ' ' -f 1; }

build_dashboard() {
  local out="$OUTBOX/00 Factory Dashboard.md" balance here
  here="$(dirname "$(readlink -f "$0")")"
  balance="$(deepseek_balance)"
  {
    printf -- '---\ntype: dashboard\nproject: t3-paperclip-aitodo\ndate: %s\nstatus: %s\n---\n' \
      "$(date -u +%F)" "$(if [ -e "$STOP_FILE" ]; then echo paused; else echo running; fi)"
    printf 'Part of [[On paperclip fork for own use]].\n\n# Factory Dashboard\n\nUpdated %s UTC.\n\n' "$(date -u '+%F %H:%M')"
    printf '## Status\n\n```\n'; "$here/factoryctl.sh" status; printf '```\n\n'
    printf '## DeepSeek\n\n%s USD left on the account. %s USD spent today.\n\n' "$balance" "$(spent_today "$balance")"
    printf '## Action required\n\n'
    { kanban list --status blocked --json | python3 -c '
import json, sys
rows = json.load(sys.stdin)
rows = rows if isinstance(rows, list) else rows.get("tasks", [])
print("\n".join("- [ ] %s: %s" % (r["id"], r["title"]) for r in rows) or "Nothing is blocked.")'; } 2>/dev/null || echo "Could not read the board."
    printf '\n## Open pull requests into %s\n\n' "$BASE_BRANCH"
    gh pr list -R "$GH_REPO" --base "$BASE_BRANCH" --state open --json number,title,url \
      -q '.[] | "- [#\(.number)](\(.url)) \(.title)"' 2>/dev/null || echo "Could not read GitHub."
  } > "$WORK/dashboard"
  mv "$WORK/dashboard" "$out"
}

remote() { "${SFTP[@]}" < "$1" > "$WORK/sftp.log" 2>&1; }

deliver() {
  local src="$1" name target local_sha last="" batch="$WORK/batch"
  name="$(basename "$src")"
  if [[ "$name" =~ [\\/:*?\"\<\>\|] ]]; then echo "skipped, bad file name: $name" >&2; return 1; fi
  target="$name"
  local_sha="$(sha "$src")"
  [ ! -f "$SENT/$name.sha256" ] || last="$(cat "$SENT/$name.sha256")"

  # What is there now? "-" keeps sftp going when the file does not exist yet.
  rm -f "$WORK/now"
  printf -- '-get "%s/%s" "%s"\n' "$REPORT_DIR" "$name" "$WORK/now" > "$batch"
  remote "$batch" || { echo "not reachable; $name stays in the outbox" >&2; return 1; }
  if [ -f "$WORK/now" ]; then
    if [ "$(sha "$WORK/now")" = "$local_sha" ]; then
      echo "$local_sha" > "$SENT/$name.sha256"; mv "$src" "$SENT/$name"; echo "already there: $name"; return 0
    fi
    if [ "$(sha "$WORK/now")" != "$last" ]; then target="${name%.md} (morty $(date -u +%F)).md"; fi
  fi

  rm -f "$WORK/back"
  printf 'put "%s" "%s/%s.tmp"\nrename "%s/%s.tmp" "%s/%s"\nget "%s/%s" "%s"\n' \
    "$src" "$REPORT_DIR" "$target" "$REPORT_DIR" "$target" "$REPORT_DIR" "$target" \
    "$REPORT_DIR" "$target" "$WORK/back" > "$batch"
  if remote "$batch" && [ -f "$WORK/back" ] && [ "$(sha "$WORK/back")" = "$local_sha" ]; then
    [ "$target" != "$name" ] || echo "$local_sha" > "$SENT/$name.sha256"
    mv "$src" "$SENT/$name"
    printf '%s\t%s\t%s/%s\n' "$(date -u +%FT%TZ)" "$local_sha" "$REPORT_DIR" "$target" >> "$FACTORY_HOME/report-delivered.tsv"
    echo "delivered: $target sha256 $local_sha"
  else
    echo "delivery was not verified; $name stays in the outbox" >&2
    return 1
  fi
}

case "${1:-}" in
  "") build_dashboard ;;
  --file) [ -f "${2:-}" ] || die "no such file: ${2:-}"; cp "$2" "$OUTBOX/" ;;
  *) sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac

if [ -f "$FACTORY_HOME/report.env" ]; then
  # shellcheck disable=SC1091
  . "$FACTORY_HOME/report.env"
fi
if [ -n "${REPORT_SFTP_SERVER:-}" ]; then
  SFTP=(sftp -b - -D "$REPORT_SFTP_SERVER")   # tests: talk to a local sftp-server, no network
elif [ -n "${REPORT_HOST:-}" ]; then
  SFTP=(sftp -b - -i "$REPORT_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 "$REPORT_USER@$REPORT_HOST")
else
  echo "no delivery target yet; $(find "$OUTBOX" -type f | wc -l) file(s) wait in $OUTBOX"
  exit 0
fi
[ -n "${REPORT_DIR:-}" ] || die "REPORT_DIR is not set"

failed=0
while IFS= read -r -d '' file; do deliver "$file" || failed=1; done < <(find "$OUTBOX" -maxdepth 1 -type f -print0)
exit "$failed"
