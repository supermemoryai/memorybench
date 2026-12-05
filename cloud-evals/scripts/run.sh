#!/bin/sh
# Usage: scripts/run.sh <config.toml> <run-id> [stage,stage,...]
# Loads keys from .env (git-ignored) into the environment for this process only, if the file exists.
cd "$(dirname "$0")/.." || exit 1
if [ -f .env ]; then set -a; . ./.env; set +a; fi
PYTHON=python3; [ -x .venv/bin/python ] && PYTHON=.venv/bin/python
# On macOS, keep the machine awake for the length of the run (a sleeping laptop stalls every stage).
KEEP=""; command -v caffeinate >/dev/null 2>&1 && KEEP="caffeinate -i"
exec $KEEP "$PYTHON" -m smevals.cli run -c "$1" -r "$2" --stage "${3:-all}"
