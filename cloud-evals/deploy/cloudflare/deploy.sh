#!/bin/sh
# Deploys the benchmark runner to Cloudflare: a Worker, one container and an R2 bucket.
# Run it from a terminal where `npx wrangler login` has been done and Docker is running.
# It reads API keys from the harness's .env (cloud-evals/.env) and writes the runner's address and access token back to it.
set -eu
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
ENV_FILE="$ROOT/.env"
BUCKET="smevals-runs"

[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE (it holds the API keys the runs use)"; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker is not running. Start OrbStack or Docker Desktop, then run this again."; exit 1; }
npm install --no-audit --no-fund >/dev/null
npx wrangler whoami >/dev/null 2>&1 || { echo "Not logged in to Cloudflare. Run: (cd deploy/cloudflare && npx wrangler login)"; exit 1; }

# The bucket that holds every run's output. Creating it again when it exists is reported and ignored.
npx wrangler r2 bucket create "$BUCKET" 2>&1 | grep -v "^$" | tail -n 2 || true

# One token guards the runner. It is created once and kept in .env.
if ! grep -q '^SMEVALS_REMOTE_TOKEN=' "$ENV_FILE"; then
	# Start on a new line even when the file's last line has no line ending
	[ -z "$(tail -c 1 "$ENV_FILE")" ] || printf '\n' >> "$ENV_FILE"
	printf 'SMEVALS_REMOTE_TOKEN=%s\n' "$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')" >> "$ENV_FILE"
fi

# Secrets go to Cloudflare with the deploy, from a temporary file that is removed afterwards.
umask 077
SECRETS="$(mktemp)"
trap 'rm -f "$SECRETS"' EXIT
python3 - "$ENV_FILE" "$SECRETS" <<'PY'
import json, sys
wanted = {"SUPERMEMORY_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "SMEVALS_REMOTE_TOKEN"}
out = {}
for line in open(sys.argv[1]):
    if "=" in line and not line.lstrip().startswith("#"):
        key, value = line.rstrip("\n").split("=", 1)
        key = key.strip().removeprefix("export ").strip()
        if key in wanted and value.strip():
            out[key] = value.strip().strip('"').strip("'")
if "SMEVALS_REMOTE_TOKEN" not in out:
    sys.exit("SMEVALS_REMOTE_TOKEN is missing from the .env file")
out["CONTROL_TOKEN"] = out.pop("SMEVALS_REMOTE_TOKEN")
json.dump(out, open(sys.argv[2], "w"))
print("secrets sent:", ", ".join(sorted(out)))
PY

# The output is kept in a file so that a failed deploy is reported as one (a pipe into tee would hide wrangler's
# exit status), then shown either way.
LOG="$(mktemp)"
trap 'rm -f "$SECRETS" "$LOG"' EXIT
if ! npx wrangler deploy --secrets-file "$SECRETS" > "$LOG" 2>&1; then
	cat "$LOG"
	echo "wrangler deploy failed; nothing was changed in .env"
	exit 1
fi
cat "$LOG"
URL="$(grep -oE 'https://[A-Za-z0-9.-]+\.workers\.dev' "$LOG" | head -n 1 || true)"
if [ -z "$URL" ]; then
	echo "Deployed, but the Worker's address was not found in the output. Add SMEVALS_REMOTE_URL=<address> to .env by hand."
	exit 1
fi
grep -v '^SMEVALS_REMOTE_URL=' "$ENV_FILE" > "$ENV_FILE.new" || true
printf 'SMEVALS_REMOTE_URL=%s\n' "$URL" >> "$ENV_FILE.new"
mv "$ENV_FILE.new" "$ENV_FILE"
chmod 600 "$ENV_FILE"
echo
echo "Runner deployed at $URL"
echo "Check it with: scripts/remote.py status   (the first call starts the container and can take a minute)"
