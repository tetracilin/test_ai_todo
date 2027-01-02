#!/usr/bin/env bash
# Shared settings and helpers for scripts/factory/*. Source this file; do not run it.
# Private values (hosts, users, key paths) never go here: this repository is public.
# They live in $FACTORY_HOME/*.env.
# shellcheck disable=SC2034

FACTORY_HOME="${FACTORY_HOME:-/root/factory}"
STOP_FILE="$FACTORY_HOME/STOP"
HERMES_ROOT="${FACTORY_HERMES_ROOT:-/root/.hermes}"
DISPATCHER_LOCK="$HERMES_ROOT/kanban/.dispatcher.lock"
BOARD="${FACTORY_BOARD:-big-bang-coding-merge-ppclip-and-gemini-todo}"
REPO_DIR="${FACTORY_REPO_DIR:-/root/projects/t3-paperclip-Aitodo}"
BASE_DIR="${FACTORY_BASE_DIR:-/root/projects/t3-factory-base}"
BASE_BRANCH="${FACTORY_BASE_BRANCH:-beta}"
GH_REPO="${FACTORY_GH_REPO:-tetracilin/test_ai_todo}"
# Cards that wait for GitHub carry this assignee. It must never be a real Hermes profile.
REVIEWER="${FACTORY_REVIEWER:-github-factory}"
HERMES_SRC="${FACTORY_HERMES_SRC:-/usr/local/lib/hermes-agent}"

MAX_SPAWN="${FACTORY_MAX_SPAWN:-2}"
RESERVE_USD="${FACTORY_RESERVE_USD:-10}"
DAILY_USD="${FACTORY_DAILY_USD:-3}"
MIN_RAM_MB="${FACTORY_MIN_RAM_MB:-4096}"
MIN_DISK_GB="${FACTORY_MIN_DISK_GB:-20}"
MAX_WORKTREES="${FACTORY_MAX_WORKTREES:-110}"
STUCK_MINUTES="${FACTORY_STUCK_MINUTES:-120}"

die() { echo "ERROR: $*" >&2; exit 1; }

kanban() { hermes -p default kanban --board "$BOARD" "$@"; }

# The gateway re-reads kanban.max_spawn on every tick. 0 means "start nothing".
get_spawn() { hermes -p default config get kanban.max_spawn 2>/dev/null | head -n 1; }

set_spawn() {
  hermes -p default config set kanban.max_spawn "$1" >/dev/null 2>&1 || true
  [ "$(get_spawn)" = "$1" ] || die "kanban.max_spawn could not be set to $1"
}

# True when some process holds the machine-wide dispatcher lock.
dispatcher_running() {
  [ -e "$DISPATCHER_LOCK" ] || return 1
  ! flock -n "$DISPATCHER_LOCK" true
}

# Shared resources (next migration number, lockfile, workflow files). See reservations.py.
reservations() {
  FACTORY_HOME="$FACTORY_HOME" FACTORY_HERMES_ROOT="$HERMES_ROOT" FACTORY_BOARD="$BOARD" FACTORY_GH_REPO="$GH_REPO" \
    FACTORY_BASE_BRANCH="$BASE_BRANCH" python3 "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/reservations.py" "$@"
}

count_status() {
  kanban stats --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["by_status"].get(sys.argv[1], 0))' "$1"
}

# Account balance in USD, or "unknown". The key is read here and never printed.
deepseek_balance() {
  python3 - "$HERMES_ROOT/.env" <<'PY'
import json, re, sys, urllib.request
try:
    text = open(sys.argv[1], errors="replace").read()
    key = re.search(r"^DEEPSEEK_API_KEY=(.*)$", text, re.M).group(1).strip().strip("\"'")
    req = urllib.request.Request("https://api.deepseek.com/user/balance",
                                 headers={"Authorization": "Bearer " + key})
    data = json.load(urllib.request.urlopen(req, timeout=20))
    print(next(b["total_balance"] for b in data["balance_infos"] if b["currency"] == "USD"))
except Exception:
    print("unknown")
PY
}

# Remembers the first balance seen each UTC day, then prints today's spend or "unknown".
spent_today() {
  local balance="$1" file="$FACTORY_HOME/balance.tsv" today first
  [ "$balance" != "unknown" ] || { echo unknown; return; }
  today="$(date -u +%F)"
  touch "$file"
  grep -q "^$today"$'\t' "$file" || printf '%s\t%s\n' "$today" "$balance" >> "$file"
  first="$(grep "^$today"$'\t' "$file" | head -n 1 | cut -f 2)"
  python3 -c 'import sys; print(f"{max(0.0, float(sys.argv[1]) - float(sys.argv[2])):.2f}")' "$first" "$balance"
}

less_than() { python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) < float(sys.argv[2]) else 1)' "$1" "$2"; }

# Moves the base folder to the newest origin/beta. New cards branch from its HEAD.
refresh_base() {
  [ -d "$BASE_DIR" ] || die "base folder $BASE_DIR is missing"
  [ -z "$(git -C "$BASE_DIR" branch --show-current)" ] || die "$BASE_DIR is on a branch; it must be detached"
  [ -z "$(git -C "$BASE_DIR" status --porcelain --untracked-files=no)" ] || die "$BASE_DIR has local changes"
  # Said out loud: inside `refresh_base || ...` bash ignores `set -e`, and the checkout of an old copy succeeds.
  git -C "$BASE_DIR" fetch --quiet origin "+refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH" || return 1
  git -C "$BASE_DIR" checkout --quiet --detach "origin/$BASE_BRANCH"
}
