#!/usr/bin/env bash
# Factory control. Deterministic: it never calls a model.
#   factoryctl.sh status    what the factory is doing now
#   factoryctl.sh pause     create STOP and stop starting workers (running cards finish)
#   factoryctl.sh resume    refresh the base folder, remove STOP, start workers again
#   factoryctl.sh drain     pause, then wait until no card is running
#   factoryctl.sh spend     DeepSeek balance and estimated spend per profile
#   factoryctl.sh blocked   cards that are blocked
#   factoryctl.sh release <card>   start gate: check one triage card, reserve what it shares, then make it ready
#   factoryctl.sh sync      read GitHub: finish merged cards, return failed ones to the worker
#   factoryctl.sh tick      health check for cron: silent unless something changed for the worse
set -euo pipefail
# shellcheck source=scripts/factory/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"
mkdir -p "$FACTORY_HOME"

cmd_pause() {
  touch "$STOP_FILE"
  set_spawn 0
  echo "PAUSED: STOP created, no new workers. Running cards: $(count_status running)"
}

cmd_resume() {
  local balance
  balance="$(deepseek_balance)"
  if [ "$balance" != "unknown" ] && less_than "$balance" "$RESERVE_USD"; then
    die "DeepSeek balance is $balance USD, below the $RESERVE_USD USD reserve; not resuming"
  fi
  dispatcher_running || die "no dispatcher is running; check: hermes -p default gateway status"
  refresh_base
  rm -f "$STOP_FILE"
  set_spawn "$MAX_SPAWN"
  echo "RUNNING: up to $MAX_SPAWN workers, base $(git -C "$BASE_DIR" rev-parse --short HEAD)"
}

cmd_drain() {
  local limit="${1:-7200}" waited=0 running
  cmd_pause
  while running="$(count_status running)"; [ "$running" -gt 0 ]; do
    [ "$waited" -lt "$limit" ] || die "$running card(s) still running after ${limit}s"
    sleep 15
    waited=$((waited + 15))
  done
  echo "DRAINED: no card is running"
}

cmd_status() {
  local spawn balance
  spawn="$(get_spawn)"
  balance="$(deepseek_balance)"
  if [ -e "$STOP_FILE" ]; then echo "stop file      present"; else echo "stop file      absent"; fi
  echo "max_spawn      ${spawn:-unset} (0 = paused)"
  if dispatcher_running; then echo "dispatcher     running"; else echo "dispatcher     NOT RUNNING"; fi
  for s in ready running review blocked triage; do printf '%-14s %s\n' "$s" "$(count_status "$s")"; done
  echo "base           $(git -C "$BASE_DIR" rev-parse --short HEAD 2>/dev/null || echo missing) (origin/$BASE_BRANCH $(git -C "$REPO_DIR" rev-parse --short "origin/$BASE_BRANCH" 2>/dev/null || echo unknown))"
  echo "ram available  $(free -m | awk '/^Mem:/{print $7}') MB"
  echo "disk free      $(df -BG --output=avail "$REPO_DIR" | tail -n 1 | tr -dc 0-9) GB"
  echo "worktrees      $(git -C "$REPO_DIR" worktree list | wc -l)"
  echo "deepseek       $balance USD left, $(spent_today "$balance") USD spent today (whole account)"
}

cmd_spend() {
  local balance
  balance="$(deepseek_balance)"
  if [ "$balance" = "unknown" ]; then
    echo "balance: unknown - check console (https://platform.deepseek.com)"
  else
    echo "balance: $balance USD, reserve $RESERVE_USD USD"
    echo "spent today: $(spent_today "$balance") USD, target $DAILY_USD USD (every profile on this account)"
  fi
  echo "estimate from Hermes session records, last 30 days (sessions without price data count as 0):"
  python3 - "$HERMES_ROOT" <<'PY'
import glob, os, sqlite3, sys, time
root = sys.argv[1]
since = time.time() - 30 * 86400
for db in [os.path.join(root, "state.db")] + sorted(glob.glob(os.path.join(root, "profiles", "*", "state.db"))):
    name = "default" if os.path.dirname(db) == root else os.path.basename(os.path.dirname(db))
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5)
        n, usd = con.execute("select count(*), coalesce(sum(estimated_cost_usd), 0) from sessions "
                             "where billing_provider = 'deepseek' and started_at >= ?", (since,)).fetchone()
    except sqlite3.Error as exc:
        print(f"  {name:28} unreadable ({exc})")
        continue
    if n:
        print(f"  {name:28} {n:4} sessions  ~{usd:.2f} USD")
PY
}

cmd_blocked() { kanban list --status blocked; }

# `hermes kanban specify` also leaves triage, but it lets a model rewrite the card. This does not.
cmd_release() {
  [ $# -eq 1 ] || die "usage: factoryctl.sh release <card>"
  # Before the card starts: two cards that both generate a migration would take the same number.
  # Exit 75 means that another card holds the resource; the card stays in triage, try again later.
  local rc=0
  exec 8> "$FACTORY_HOME/release.lock"
  flock 8  # one release at a time, so a failed one cannot give back what another just took for the same card
  reservations admit "$1" || return $?
  (refresh_base) || rc=$?  # a subshell, so that `die` in there still gives the reservation back
  [ "$rc" -ne 0 ] || start_card "$1" || rc=$?
  [ "$rc" -eq 0 ] || reservations cancel "$1" >/dev/null
  return "$rc"
}

start_card() {
  HERMES_HOME="$HERMES_ROOT" HERMES_KANBAN_BOARD="$BOARD" "$HERMES_SRC/.venv/bin/python" - "$1" "$HERMES_SRC" "$HERMES_ROOT" <<'PY'
import os, re, sys
card, src, root = sys.argv[1:]
sys.path.insert(0, src)
from hermes_cli import kanban_db as kb, kanban_db_connect as kbc
with kbc.connect_closing() as conn:
    task = kb.get_task(conn, card)
    if task is None:
        sys.exit(f"NOT READY {card}: no such card")
    body, problems = task.body or "", []
    if task.status != "triage":
        problems.append(f"status is {task.status}, not triage")
    if not re.search(r"^GOAL: \S", body, re.M):
        problems.append("no GOAL line")
    criteria = re.findall(r"^\d+\. \S", body.partition("ACCEPTANCE")[2], re.M)
    if not 2 <= len(criteria) <= 6:
        problems.append(f"{len(criteria)} acceptance criteria, needs 2 to 6")
    if not re.search(r"^RISK TIER: T[01]$", body, re.M):
        problems.append("risk tier is not T0 or T1")
    if not task.assignee or not os.path.isdir(os.path.join(root, "profiles", task.assignee)):
        problems.append(f"assignee {task.assignee} is not a profile")
    if task.workspace_kind != "worktree" or not task.project_id:
        problems.append("not a worktree card of a project")
    if not task.max_runtime_seconds or task.max_runtime_seconds > 5400:
        problems.append("max runtime is not set or is over 90m")
    if task.max_retries is None or task.max_retries > 2:
        problems.append("max retries is not set or is over 2")
    if problems:
        sys.exit(f"NOT READY {card}: " + "; ".join(problems))
    if not kb.specify_triage_task(conn, card, author="factoryctl"):
        sys.exit(f"NOT READY {card}: the card changed while it was checked")
    print(f"RELEASED {card}: {kb.get_task(conn, card).status}, {task.assignee}, {len(criteria)} criteria")
PY
}

# Worker cards that wait for GitHub are `scheduled` without a deadline. Move them to `review` under
# a name that is no Hermes profile, so nothing starts on them. Both steps run in one process.
adopt_waiting_cards() {
  HERMES_HOME="$HERMES_ROOT" HERMES_KANBAN_BOARD="$BOARD" "$HERMES_SRC/.venv/bin/python" - "$HERMES_SRC" "$REVIEWER" <<'PY'
import sys
src, reviewer = sys.argv[1:]
sys.path.insert(0, src)
from hermes_cli import kanban_db as kb, kanban_db_connect as kbc
with kbc.connect_closing() as conn:
    for task in kb.list_tasks(conn, status="scheduled"):
        run = kb.latest_run(conn, task.id)
        note = (run.summary if run else "") or ""
        if not (task.branch_name or "").startswith("t3-factory/") or not note.startswith("WAITING FOR GITHUB"):
            continue
        ok = kb.unblock_task(conn, task.id) and kb.request_review(conn, task.id, summary=note, reviewer=reviewer)
        print(f"{task.id}\t{'adopted' if ok else 'NOT adopted'}\t{note[:80]}")
PY
}

cmd_sync() {
  local rc=0
  adopt_waiting_cards || rc=$?
  BOARD="$BOARD" GH_REPO="$GH_REPO" BASE_BRANCH="$BASE_BRANCH" REPO_DIR="$REPO_DIR" REVIEWER="$REVIEWER" \
    FACTORY_HOME="$FACTORY_HOME" python3 "$(dirname "$(readlink -f "$0")")/card-sync.py" || rc=$?
  reservations reconcile || rc=$?
  refresh_base
  return "$rc"
}

cmd_tick() {
  local alerts="" balance today ram disk trees stuck last="$FACTORY_HOME/last-alerts"
  add() { alerts+="- $*"$'\n'; }

  if [ -e "$STOP_FILE" ] && [ "$(get_spawn)" != "0" ]; then
    set_spawn 0
    add "STOP exists but workers were allowed; set max_spawn back to 0"
  fi

  (refresh_base) 2>/dev/null || add "the base folder could not be moved to origin/$BASE_BRANCH; new cards may start from old code"
  dispatcher_running || add "no kanban dispatcher is running"

  balance="$(deepseek_balance)"
  if [ "$balance" = "unknown" ]; then
    add "DeepSeek balance is unknown; check the console"
  else
    today="$(spent_today "$balance")"
    if less_than "$balance" "$RESERVE_USD"; then
      if [ ! -e "$STOP_FILE" ]; then cmd_pause >/dev/null; fi
      add "DeepSeek balance is below the $RESERVE_USD USD reserve; the factory is paused"
    fi
    if less_than "$DAILY_USD" "$today"; then add "DeepSeek spend today is above the $DAILY_USD USD target"; fi
  fi

  ram="$(free -m | awk '/^Mem:/{print $7}')"
  [ "$ram" -ge "$MIN_RAM_MB" ] || add "available RAM is below $MIN_RAM_MB MB (this host has no swap)"
  disk="$(df -BG --output=avail "$REPO_DIR" | tail -n 1 | tr -dc 0-9)"
  [ "$disk" -ge "$MIN_DISK_GB" ] || add "free disk is below $MIN_DISK_GB GB"
  trees="$(git -C "$REPO_DIR" worktree list | wc -l)"
  [ "$trees" -le "$MAX_WORKTREES" ] || add "more than $MAX_WORKTREES worktrees; run janitor-worktrees.sh"

  stuck="$(kanban list --status running --json | python3 -c '
import json, sys, time
limit = float(sys.argv[1]) * 60
rows = json.load(sys.stdin)
rows = rows if isinstance(rows, list) else rows.get("tasks", [])
print(" ".join(r["id"] for r in rows if r.get("started_at") and time.time() - r["started_at"] > limit))' "$STUCK_MINUTES")"
  [ -z "$stuck" ] || add "running longer than $STUCK_MINUTES minutes: $stuck"

  # Speak only when the set of problems changed, so cron does not repeat itself.
  alerts="${alerts%$'\n'}"
  if [ "$alerts" != "$(cat "$last" 2>/dev/null || true)" ]; then
    printf '%s' "$alerts" > "$last"
    if [ -n "$alerts" ]; then printf 'T3 factory needs attention:\n%s\n' "$alerts"; else echo "T3 factory: all checks are fine again"; fi
  fi
}

case "${1:-}" in
  status|pause|resume|drain|spend|blocked|release|sync|tick) c="$1"; shift; "cmd_$c" "$@" ;;
  *) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
