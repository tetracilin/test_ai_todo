#!/usr/bin/env bash
# Factory control. Deterministic: it never calls a model.
#   factoryctl.sh status    what the factory is doing now
#   factoryctl.sh pause     create STOP and stop starting workers (running cards finish)
#   factoryctl.sh resume    refresh the base folder, remove STOP, start workers again
#   factoryctl.sh drain     pause, then wait until no card is running
#   factoryctl.sh spend     DeepSeek balance and estimated spend per profile
#   factoryctl.sh blocked   cards that are blocked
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
  status|pause|resume|drain|spend|blocked|tick) c="$1"; shift; "cmd_$c" "$@" ;;
  *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
