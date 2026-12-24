#!/usr/bin/env bash
# e2e.sh - Workload Identity with real software: SPIRE, PKI Manager and OpenBao (decision-020).
#
# It creates a trust domain, starts the downloaded files without a change and checks the
# certificates with OpenSSL.
#
#   tests/spiffe/e2e.sh     needs docker, openssl, jq, curl and the workspace dependencies
#                           (settings: see lib.sh)
# shellcheck disable=SC2034  # lib.sh reads it
ID="spiffe-e2e-$$"
DOMAIN="e2e-$$.test"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
check "nginx sends the SPIRE routes to the backend" bash -c "curl -sS --cacert '$W/tls/ca.crt' https://localhost:$TLS_PORT/api/v1/external/spire/v1/auth/token/lookup-self | grep -q 'the token is unknown'"

check "the dashboard request of the web UI, with all its queries in one path, gets an answer" bash -c "curl -sS -o /dev/null -w '%{http_code}' '$API/trpc/spiffe.list,dashboard.stats,dashboard.expiringSoon,ssh.mon.metrics,ssh.host.list,ssh.user.listIdentities?batch=1&input=%7B%222%22%3A%7B%22limit%22%3A5%7D%7D' | grep -Eq '^20'"

echo "== New domain, files, start"
trpc spiffe.create "$(jq -n --arg n "$DOMAIN" --arg u "https://host.docker.internal:$TLS_PORT" --rawfile ca "$W/tls/ca.crt" '{name:$n,serverAddress:"spire.example.com",pkiUrl:$u,pkiTlsCaPem:$ca}')" > "$W/created.json"
trpc spiffe.renewKit "{\"name\":\"$DOMAIN\"}" > "$W/kit.json"
jq -er .result.data.archive "$W/kit.json" | base64 -d > "$W/kit.tar" || { cat "$W/created.json" "$W/kit.json"; exit 1; }
tar -xpf "$W/kit.tar" -C "$W/kit" --strip-components 1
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

echo "== Audit"
kit exec -T spire-server /opt/spire/bin/spire-server entry create -parentID "spiffe://$DOMAIN/host" -spiffeID "spiffe://$DOMAIN/audited" -selector unix:uid:1 >/dev/null
check "the SPIRE log has an audit line for a new entry" bash -c "docker compose --project-directory '$W/kit' logs --no-color spire-server | grep 'type=audit' | grep -q 'method=BatchCreateEntry'"
check "PKI Manager shows the first signature, with the token that asked" bash -c "curl -sS -G '$API/trpc/spiffe.activity' --data-urlencode 'input={\"name\":\"$DOMAIN\",\"kind\":\"server\"}' | jq -e '.result.data.items[-1] | .renewal == false and .status == \"success\" and .actorName == \"SPIRE server of $DOMAIN\" and .ipAddress != null'"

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
