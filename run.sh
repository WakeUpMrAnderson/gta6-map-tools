#!/usr/bin/env bash
# Entry point for bash: ./run.sh start | stop | restart | status | rebuild | logs
exec node "$(cd "$(dirname "$0")" && pwd)/src/scripts/ctl.mjs" "$@"