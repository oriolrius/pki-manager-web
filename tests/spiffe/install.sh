#!/usr/bin/env bash
# install.sh - the install command of Workload Identity, as a user runs it (decision-020):
# the demo with its one permitted and four refused connections, and an identity server.
#
#   tests/spiffe/install.sh     needs docker, openssl, jq, curl and the workspace dependencies
#                               (settings: see lib.sh). The server part needs a free port 8081.
# shellcheck disable=SC2034  # lib.sh reads it
ID="spiffe-install-$$"
DOMAIN="install$$.test"
DEMO=; SERVER=
test_cleanup() {
  [ -x "$DEMO/demo.sh" ] && "$DEMO/demo.sh" remove >/dev/null 2>&1
  [ -d "$SERVER" ] && docker compose --project-directory "$SERVER" down -v >/dev/null 2>&1
  true
}
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
export HOME="$W/home"; mkdir "$HOME"
DEMO="$HOME/pki-manager/pki-manager-demo"; SERVER="$HOME/pki-manager/spire-install$$-test"
URL="https://host.docker.internal:$TLS_PORT"; CA="$W/tls/ca.crt"
export DEMO_PORT; DEMO_PORT="$(free_port)"
if [ -n "$(docker ps -aq --filter label=com.docker.compose.project=pki-manager-demo)" ]; then echo "a demo is on this machine: remove it first"; exit 1; fi
# The command of the web UI. The first curl gets the script, and the script gets the code.
install() { curl -fsSL --cacert "$CA" --resolve "host.docker.internal:$TLS_PORT:127.0.0.1" "$URL/api/v1/install/run.sh" | sh -s -- "$1" "$URL" "$2" "$CA"; }
code() { trpc spiffe.createCode "{\"name\":\"$1\"}" | jq -er .result.data.code; }
address() { jq -n --arg u "$URL" --rawfile ca "$CA" '{pkiUrl:$u,pkiTlsCaPem:$ca} + $ARGS.named' "$@"; }

echo "== Demo"
NAME="$(trpc spiffe.createDemo "$(address)" | jq -er .result.data.name)"; CODE="$(code "$NAME")"
check "a port that is not a number stops the script before it uses the code" bash -c "! curl -fsSL --cacert '$CA' --resolve 'host.docker.internal:$TLS_PORT:127.0.0.1' '$URL/api/v1/install/run.sh' | DEMO_PORT='1;id' sh -s -- pki-manager-demo '$URL' '$CODE' '$CA'"
node -e "require('net').createServer().listen($DEMO_PORT,'127.0.0.1')" & BUSY=$!; sleep 1
check "a busy port stops the script before it uses the code" bash -c "! curl -fsSL --cacert '$CA' --resolve 'host.docker.internal:$TLS_PORT:127.0.0.1' '$URL/api/v1/install/run.sh' | sh -s -- pki-manager-demo '$URL' '$CODE' '$CA'"
kill "$BUSY"; wait "$BUSY" 2>/dev/null || true
install pki-manager-demo "$CODE" 2>&1 | tee "$W/demo.log" || bad "the demo command"
check "one connection is permitted and four are refused" bash -c "[ \$(grep -c '^  ALLOWED ' '$W/demo.log') = 1 ] && [ \$(grep -c '^  REFUSED ' '$W/demo.log') = 4 ] && ! grep -q WRONG '$W/demo.log'"
check "the app reads PostgreSQL with no password" bash -c "curl -fsS http://127.0.0.1:$DEMO_PORT/ | jq -e '.visits >= 1 and (.database_url | test(\"//[^@]*:\") | not)'"
check "the same code does not work again" bash -c "[ \$(printf '%s' '$CODE' | curl -sS --cacert '$CA' --resolve 'host.docker.internal:$TLS_PORT:127.0.0.1' -o /dev/null -w '%{http_code}' -H 'Content-Type: text/plain' --data-binary @- '$URL/api/v1/install/redeem') = 409 ]"
sed -i "s#--allow-uri=spiffe://.*/app#--allow-all#" "$DEMO/compose.yaml"
docker compose --project-directory "$DEMO" up -d --wait >/dev/null 2>&1
check "the check of the demo fails when the database permits every identity" bash -c "! '$DEMO/demo.sh' check > '$W/sabotage.log' 2>&1 && grep -q WRONG '$W/sabotage.log'"
check "demo.sh remove works" "$DEMO/demo.sh" remove
check "nothing of the demo stays on the machine" bash -c "[ -z \"\$(docker ps -aq --filter label=com.docker.compose.project=pki-manager-demo)\$(docker volume ls -q --filter label=com.docker.compose.project=pki-manager-demo)\$(docker network ls -q --filter label=com.docker.compose.project=pki-manager-demo)\$(docker images -q pki-manager-demo-app)\" ] && [ ! -e '$DEMO' ]"
check "PKI Manager deletes the demo domain and its keys" bash -c "curl -sS -X POST -H 'content-type: application/json' '$API/trpc/spiffe.removeDemo' -d '{\"name\":\"$NAME\"}' | jq -e .result.data.keysDestroyed"

echo "== Identity server"
if [ -n "$(docker ps -q --filter publish=8081)" ] || curl -s -o /dev/null --max-time 2 http://127.0.0.1:8081/; then
  echo "SKIP  port 8081 is in use on this machine"
else
  trpc spiffe.create "$(address --arg name "$DOMAIN" --arg serverAddress spire.example.com)" >/dev/null
  install "spire-install$$-test" "$(code "$DOMAIN")" > "$W/server.log" 2>&1 && ok "one command starts the identity server" || { bad "one command starts the identity server"; cat "$W/server.log"; }
  check "PKI Manager shows the domain as healthy, and who used the code" bash -c "curl -sS -G '$API/trpc/spiffe.get' --data-urlencode 'input={\"name\":\"$DOMAIN\"}' | jq -e '.result.data | .health==\"healthy\" and .code.usedAt != null'"
fi

[ "$FAILED" = 0 ] && echo "ALL PASS"
exit "$FAILED"
