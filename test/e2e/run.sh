#!/usr/bin/env bash
# End-to-end check: fake Canvas + fake Cloudflare Access + wrangler dev + the full OAuth and MCP flow.
set -euo pipefail
cd "$(dirname "$0")/../.."
export ACCESS_CLIENT_ID=e2e-client-0001
export ACCESS_CLIENT_SECRET=$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")
ENVFILE=$(mktemp)
printf 'CANVAS_TOKEN=test-canvas-token\nALLOW_LOOPBACK_CANVAS=true\nALLOW_LOOPBACK_ACCESS=true\nACCESS_ISSUER=http://127.0.0.1:9922/cdn-cgi/access/sso/oidc/%s\nACCESS_CLIENT_ID=%s\nACCESS_CLIENT_SECRET=%s\nALLOWED_EMAILS=owner@example.edu\n' "$ACCESS_CLIENT_ID" "$ACCESS_CLIENT_ID" "$ACCESS_CLIENT_SECRET" > "$ENVFILE"
# Local dev cannot reach Workers AI without a Cloudflare sign-in, so the test
# runs from a copy of wrangler.jsonc without the "ai" binding.
CONFIG=test/e2e/.wrangler.e2e.json
node -e '
const fs = require("fs");
const text = fs.readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
const config = JSON.parse(text);
delete config.ai;
delete config.$schema;
config.main = "../../src/index.ts";
fs.writeFileSync(process.argv[1], JSON.stringify(config, null, 1));
' "$CONFIG"
if curl -s -o /dev/null http://localhost:8787/ 2>/dev/null; then rm -f "$ENVFILE" "$CONFIG"; echo "Port 8787 is already in use; stop that server first." >&2; exit 1; fi
node test/e2e/fake-canvas.mjs 9911 & FAKE=$!
node test/e2e/fake-access.mjs 9922 & ACCESS=$!
npx wrangler dev --config "$CONFIG" --port 8787 --env-file "$ENVFILE" --var CANVAS_BASE_URL:http://127.0.0.1:9911 --var ALLOWED_REDIRECT_HOSTS:claude.ai > /tmp/canvas-e2e-wrangler.log 2>&1 & DEV=$!
# wrangler dev starts workerd child processes, so stop the whole tree.
kill_tree() { local child; for child in $(pgrep -P "$1"); do kill_tree "$child"; done; kill "$1" 2>/dev/null || true; }
trap 'kill_tree $FAKE; kill_tree $ACCESS; kill_tree $DEV; rm -f "$ENVFILE" "$CONFIG"' EXIT
for _ in $(seq 1 60); do curl -s -o /dev/null http://localhost:8787/ && break; sleep 1; done
node test/e2e/flow.mjs http://localhost:8787 http://127.0.0.1:9911 http://127.0.0.1:9922
