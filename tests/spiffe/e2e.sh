#!/usr/bin/env bash
# e2e.sh - Workload Identity with real software: SPIRE, PKI Manager and OpenBao (decision-020).
#
# It starts the backend of this checkout, nginx with a private TLS certificate and
# docker/nginx.conf in front of it, creates a trust domain, starts the downloaded kit without a
# change and checks the certificates with OpenSSL. It removes only what it made.
#
#   tests/spiffe/e2e.sh            needs docker, openssl, jq, curl and the workspace dependencies
#   KEEP=1 tests/spiffe/e2e.sh     leaves everything running
#   OPENBAO_ADDR=... (and the other settings of scripts/openbao-test.sh): use that OpenBao
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
ID="spiffe-e2e-$$"
DOMAIN="e2e-$$.test"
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
  docker rm -f "$ID-nginx" >/dev/null 2>&1
  [ -n "$BACKEND_PID" ] && kill "$BACKEND_PID" 2>/dev/null
  [ -n "$STARTED_BAO" ] && bash "$ROOT/scripts/openbao-test.sh" down "$ID" 2>/dev/null
  rm -r -- "$W"
}
trap cleanup EXIT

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
trpc() { curl -sS -X POST -H 'content-type: application/json' "$API/trpc/$1" --data-binary "$2"; }
show() { curl -sS -G "$API/trpc/spiffe.get" --data-urlencode "input={\"name\":\"$DOMAIN\"}" | jq .result.data; }
check "nginx sends the SPIRE routes to the backend" bash -c "curl -sS --cacert '$W/tls/ca.crt' https://localhost:$TLS_PORT/api/v1/external/spire/v1/auth/token/lookup-self | grep -q 'the token is unknown'"

check "the dashboard request of the web UI, with all its queries in one path, gets an answer" bash -c "curl -sS -o /dev/null -w '%{http_code}' '$API/trpc/spiffe.list,dashboard.stats,dashboard.expiringSoon,ssh.mon.metrics,ssh.host.list,ssh.user.listIdentities?batch=1&input=%7B%222%22%3A%7B%22limit%22%3A5%7D%7D' | grep -Eq '^20'"

echo "== New domain, files, start"
trpc spiffe.create "$(jq -n --arg n "$DOMAIN" --arg u "https://host.docker.internal:$TLS_PORT" --rawfile ca "$W/tls/ca.crt" '{name:$n,serverAddress:"spire.example.com",pkiUrl:$u,pkiTlsCaPem:$ca}')" > "$W/created.json"
jq -e .result.data.token "$W/created.json" >/dev/null || { cat "$W/created.json"; exit 1; }
jq -c '.result.data.files[]' "$W/created.json" | while read -r f; do
  p="$W/kit/$(jq -r .path <<<"$f")"; mkdir -p "$(dirname "$p")"; jq -j .content <<<"$f" > "$p"; chmod "$(printf '%o' "$(jq .mode <<<"$f")")" "$p"
done
# Another project can use port 8081 on this computer: only the published port changes.
sed -i 's/ports: \["8081:8081"\]/ports: ["127.0.0.1::8081"]/' "$W/kit/compose.yaml"
check "SPIRE starts with the files of the UI and is healthy" kit up -d --wait --wait-timeout 90

echo "== Certificates"
show > "$W/domain.json"; jq -r .rootPem "$W/domain.json" > "$W/root.crt"
check "PKI Manager shows one intermediate and the state healthy" jq -e '.health=="healthy" and (.intermediates|length)==1' "$W/domain.json"
srv x509 mint -spiffeID "spiffe://$DOMAIN/web" > "$W/mint.txt"
awk '/BEGIN CERTIFICATE/{n++; f=1} f{print > d "/c" n ".crt"} /END CERTIFICATE/{f=0}' d="$W" "$W/mint.txt"
check "an identity of SPIRE verifies against the domain root (strict)" openssl verify -x509_strict -CAfile "$W/root.crt" -untrusted "$W/c2.crt" "$W/c1.crt"
openssl x509 -in "$W/c1.crt" -noout -text > "$W/svid.txt"; openssl x509 -in "$W/c2.crt" -noout -text > "$W/inter.txt"
check "the identity is spiffe://$DOMAIN/web" grep -q "URI:spiffe://$DOMAIN/web" "$W/svid.txt"
check "the intermediate is CA:TRUE, pathlen:0" grep -q "CA:TRUE, pathlen:0" "$W/inter.txt"
check "the intermediate has the one name spiffe://$DOMAIN" bash -c "[ \"\$(openssl x509 -in '$W/c2.crt' -noout -ext subjectAltName | tail -1 | tr -d ' ')\" = 'URI:spiffe://$DOMAIN' ]"
check "the root in the SPIRE bundle is the root of PKI Manager" bash -c "[ \"\$(docker compose --project-directory '$W/kit' exec -T spire-server /opt/spire/bin/spire-server bundle show | openssl x509 -noout -fingerprint -sha256)\" = \"\$(openssl x509 -in '$W/root.crt' -noout -fingerprint -sha256)\" ]"

echo "== Restart, outage and stop"
kit restart spire-server >/dev/null 2>&1; kit up -d --wait --wait-timeout 60 >/dev/null 2>&1
check "a restart does not need a new intermediate" bash -c "[ \"\$(curl -sS -G '$API/trpc/spiffe.get' --data-urlencode 'input={\"name\":\"$DOMAIN\"}' | jq '.result.data.intermediates|length')\" = 1 ]"
kill "$BACKEND_PID"; wait "$BACKEND_PID" 2>/dev/null || true; BACKEND_PID=""
kit restart spire-server >/dev/null 2>&1
check "SPIRE starts again and gives identities while PKI Manager is off" bash -c "for i in \$(seq 20); do docker compose --project-directory '$W/kit' exec -T spire-server /opt/spire/bin/spire-server x509 mint -spiffeID spiffe://$DOMAIN/off && exit 0; sleep 1; done; exit 1"
(cd "$ROOT/backend" && PORT="$PORT" exec node --import tsx src/server.ts >> "$W/backend.log" 2>&1) & BACKEND_PID=$!
for _ in $(seq 60); do curl -fsS "$API/health" >/dev/null 2>&1 && break; sleep 0.5; done
trpc spiffe.setStatus "{\"name\":\"$DOMAIN\",\"status\":\"stopped\"}" >/dev/null
kit down -v >/dev/null 2>&1; kit up -d >/dev/null 2>&1
check "a stopped domain gives no intermediate, and the SPIRE log says why" bash -c "for i in \$(seq 30); do docker compose --project-directory '$W/kit' logs --no-color | grep -q 'is stopped in PKI Manager' && exit 0; sleep 1; done; exit 1"

[ "$FAILED" = 0 ] && echo "ALL PASS"
exit "$FAILED"
