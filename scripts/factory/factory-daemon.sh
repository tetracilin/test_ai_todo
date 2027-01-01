#!/usr/bin/env bash
# Starts a standalone kanban dispatcher, but only when that is safe:
#   exit 1  the STOP file exists
#   exit 3  another process (normally the Hermes gateway) already dispatches this board
# On this host the gateway owns the dispatcher, so the normal way to start and stop the factory
# is factoryctl.sh. This script is the fallback for a host without a gateway.
set -euo pipefail
# shellcheck source=scripts/factory/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

if [ -e "$STOP_FILE" ]; then
  echo "refusing to start: $STOP_FILE exists" >&2
  exit 1
fi

if dispatcher_running; then
  echo "refusing to start: a dispatcher already holds $DISPATCHER_LOCK." >&2
  echo "The gateway dispatches this board. Use factoryctl.sh resume instead." >&2
  exit 3
fi

# `hermes kanban daemon` is deprecated and exits 2 unless --force is given (hidden from --help).
exec hermes -p default kanban --board "$BOARD" daemon --force \
  --interval 60 --max "$MAX_SPAWN" --pidfile "$FACTORY_HOME/daemon.pid" --verbose
