# shellcheck shell=bash
# lib.sh - the start and the end of the Workload Identity tests: OpenBao, the backend of this
# checkout, and nginx with a private TLS certificate and docker/nginx.conf in front of it.
# Each test sources it with ID and DOMAIN set. It removes only what the test made.
#   KEEP=1                     leaves everything running
#   OPENBAO_ADDR=... (and the other settings of scripts/openbao-test.sh): use that OpenBao
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
W="$(mktemp -d "${TMPDIR:-/tmp}/$ID.XXXX")"
STARTED_BAO=""; BACKEND_PID=""; FAILED=0
kit() { docker compose --project-directory "$W/kit" "$@"; }
srv() { kit exec -T spire-server /opt/spire/bin/spire-server "$@"; }
free_port() { node -e 'const s=require("net").createServer().listen(0,"0.0.0.0",()=>{console.log(s.address().port);s.close()})'; }
ok() { printf 'PASS  %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; FAILED=1; }
check() { local m="$1"; shift; if "$@" >>"$W/checks.log" 2>&1; then ok "$m"; else bad "$m"; fi; }
cleanup() {
  local rc=$?
  if [ "$rc" != 0 ] || [ "$FAILED" != 0 ]; then
    echo "--- backend"; tail -30 "$W/backend.log" 2>/dev/null || true
    echo "--- spire"; kit logs --no-color --tail 30 2>/dev/null || true
  fi
  if [ -n "${KEEP:-}" ]; then echo "kept: $W"; return; fi
  [ -f "$W/kit/compose.yaml" ] && kit down -v >/dev/null 2>&1
  if declare -F test_cleanup >/dev/null; then test_cleanup; fi
  docker rm -f "$ID-nginx" >/dev/null 2>&1
  [ -n "$BACKEND_PID" ] && kill "$BACKEND_PID" 2>/dev/null
  [ -n "$STARTED_BAO" ] && bash "$ROOT/scripts/openbao-test.sh" down "$ID" 2>/dev/null
  rm -r -- "$W"
}
trap cleanup EXIT
# With set -e a command can stop the test with no text: say which one.
trap 'echo "stopped at ${BASH_SOURCE[0]}:$LINENO: $BASH_COMMAND"' ERR

echo "== PKI Manager with OpenBao"
if [ -z "${OPENBAO_ADDR:-}" ]; then
  STARTED_BAO=1
  bash "$ROOT/scripts/openbao-test.sh" up "$ID" > "$W/bao.env" 2>"$W/bao.log" || { cat "$W/bao.log"; exit 1; }
  set -a; . "$W/bao.env"; set +a
fi
PORT="$(free_port)"; TLS_PORT="$(free_port)"
export DATABASE_PATH="$W/pki.db" HOST=0.0.0.0 NODE_ENV=production ALLOW_UNAUTHENTICATED_SPIFFE=true CRL_DISTRIBUTION_URL=http://crl.example.com/crl
unset OIDC_ISSUER OIDC_AUDIENCE
(cd "$ROOT/backend" && npx tsx src/db/migrate.ts > "$W/migrate.log" 2>&1)
(cd "$ROOT/backend" && PORT="$PORT" exec node --import tsx src/server.ts > "$W/backend.log" 2>&1) & BACKEND_PID=$!

echo "== nginx with a private certificate"
mkdir "$W/tls" "$W/kit"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -keyout "$W/tls/ca.key" -out "$W/tls/ca.crt" -subj "/CN=e2e TLS CA" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$W/tls/tls.key" -out "$W/tls/tls.csr" -subj "/CN=pki" 2>/dev/null
openssl x509 -req -in "$W/tls/tls.csr" -CA "$W/tls/ca.crt" -CAkey "$W/tls/ca.key" -CAcreateserial -days 2 -out "$W/tls/tls.crt" \
  -extfile <(printf 'subjectAltName=DNS:host.docker.internal,DNS:localhost\nbasicConstraints=critical,CA:FALSE') 2>/dev/null
chmod 0644 "$W/tls/tls.key"
# The locations of the product configuration, with TLS and the address of this backend.
sed -e 's/^user .*/user nginx;/' -e '/csp-sources.conf/d' -e 's#include /etc/nginx/pki/[a-z-]*.conf;##' \
  -e "s#listen 8080;#listen 8443 ssl; ssl_certificate /tls/tls.crt; ssl_certificate_key /tls/tls.key;#" \
  -e "s#http://backend:3000#http://host.docker.internal:$PORT#g" "$ROOT/docker/nginx.conf" > "$W/nginx.conf"
docker run -d --name "$ID-nginx" --add-host host.docker.internal:host-gateway -p "$TLS_PORT:8443" \
  -v "$W/nginx.conf:/etc/nginx/nginx.conf:ro" -v "$W/tls:/tls:ro" "$(sed -n 's/^FROM \(nginx[^ ]*\).*/\1/p' "$ROOT/docker/Dockerfile" | head -1)" >/dev/null
API="http://127.0.0.1:$PORT"
for _ in $(seq 60); do curl -fsS "$API/health" >/dev/null 2>&1 && break; sleep 0.5; done
for _ in $(seq 60); do curl -sS -o /dev/null --cacert "$W/tls/ca.crt" "https://localhost:$TLS_PORT/" 2>/dev/null && break; sleep 0.5; done
trpc() { curl -sS -X POST -H 'content-type: application/json' "$API/trpc/$1" --data-binary "$2"; }
show() { curl -sS -G "$API/trpc/spiffe.get" --data-urlencode "input={\"name\":\"$DOMAIN\"}" | jq .result.data; }
