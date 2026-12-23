/**
 * The demo of Workload Identity (decision-020): a FastAPI app reads PostgreSQL with no password,
 * and four other clients are refused. All of it runs on one machine with Docker Compose.
 */
import { SPIRE_SERVER_IMAGE, pem, serverFiles, type KitFile, type ServerKitInput } from './spiffe-kit.js';

const SPIRE_AGENT_IMAGE = 'ghcr.io/spiffe/spire-agent:1.17.0@sha256:c4d41fa99d607d9dfc9c176fc461bbdf4afc980252a15958bb666ba477ac5221';
const GHOSTUNNEL_IMAGE = 'ghostunnel/ghostunnel:v1.12.0-alpine@sha256:c9d3a309429765bf6259ea292049065987ed25d65de7b2fcad31580ce5b5e6dd';
const POSTGRES_IMAGE = 'postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325';
const PYTHON_IMAGE = 'ghcr.io/astral-sh/uv:python3.13-alpine@sha256:e7bf1edaf7135c675040863f5c6a42bf7322992c0169623455eef570d6a40a10';
/** One demo on one machine: the name is fixed, so that a second start finds the first one. */
export const DEMO_FOLDER = 'pki-manager-demo';

export function demoKit(i: ServerKitInput & { rootPem: string }): KitFile[] {
  const td = i.trustDomain;
  const entry = (name: string) => ({
    spiffe_id: `spiffe://${td}/${name}`, parent_id: `spiffe://${td}/host`, selectors: [{ type: 'docker', value: `label:spiffe.workload:${name}` }], x509_svid_ttl: 3600,
  });
  return [
    { path: 'compose.yaml', mode: 0o644, content: `# Demo of Workload Identity. Made by PKI Manager. Start: ./demo.sh up. Remove: ./demo.sh remove
# There is no password, key or certificate in this file. The app and PostgreSQL see only unix sockets.
name: ${DEMO_FOLDER}
services:
  spire-server:
    image: ${SPIRE_SERVER_IMAGE}
    command: ["-config", "/etc/spire/server/server.conf"]
    env_file: ./secrets/token.env
    volumes:
      - ./server.conf:/etc/spire/server/server.conf:ro
      - ./pki:/run/pki:ro
      - server-data:/var/lib/spire/server
    networks: [spire]
    extra_hosts: ["host.docker.internal:host-gateway"]
    healthcheck:
      test: ["CMD", "/opt/spire/bin/spire-server", "healthcheck"]
      interval: 2s
      retries: 45
    restart: unless-stopped
  # The agent looks at the containers of this machine, to know which program asks.
  spire-agent:
    image: ${SPIRE_AGENT_IMAGE}
    command: ["-config", "/etc/spire/agent/agent.conf"]
    pid: host
    volumes:
      - ./agent.conf:/etc/spire/agent/agent.conf:ro
      - ./pki:/run/pki:ro
      - ./secrets/join-token:/run/join-token:ro
      - agent-data:/var/lib/spire/agent
      - agent-socket:/run/spire
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks: [spire]
    healthcheck:
      test: ["CMD", "/opt/spire/bin/spire-agent", "healthcheck", "-socketPath", "/run/spire/api.sock"]
      interval: 2s
      retries: 30
    restart: unless-stopped

  app:
    build: ./app
    environment: {DATABASE_URL: "postgresql://app@/appdb?host=/run/db"}
    volumes: ["app-db-socket:/run/db:ro"]
    networks: [web]
    ports: ["127.0.0.1:\${DEMO_PORT:-18080}:8000"]
    restart: unless-stopped
  # The tunnel has the identity, not the app. The label tells SPIRE which one.
  app-tunnel:
    image: ${GHOSTUNNEL_IMAGE}
    labels: {spiffe.workload: app}
    user: "65534:65534"
    # A tunnel that was killed leaves its socket file: remove it first.
    entrypoint: ["/bin/sh", "-c", "rm -f /run/db/.s.PGSQL.5432; exec ghostunnel \\"$$@\\"", "--"]
    command:
      - client
      - --use-workload-api-addr=unix:///run/spire/api.sock
      - --use-workload-api-timeout=0
      - --listen=unix:/run/db/.s.PGSQL.5432
      - --target=db-tunnel:5432
      - --verify-uri=spiffe://${td}/db
    volumes: ["agent-socket:/run/spire:ro", "app-db-socket:/run/db"]
    networks: [mtls]
    restart: unless-stopped

  db:
    image: ${POSTGRES_IMAGE}
    command: ["postgres", "-c", "listen_addresses=", "-c", "hba_file=/etc/pg_hba.conf"]
    network_mode: none
    environment: {POSTGRES_HOST_AUTH_METHOD: trust}  # only for the first start; pg_hba.conf is the policy
    volumes:
      - db-data:/var/lib/postgresql/data
      - db-socket:/var/run/postgresql
      - ./db/pg_hba.conf:/etc/pg_hba.conf:ro
      - ./db/init.sql:/docker-entrypoint-initdb.d/init.sql:ro
    healthcheck:
      test: ["CMD", "psql", "-U", "app", "-d", "appdb", "-c", "select 1"]
      interval: 2s
      retries: 45
    restart: unless-stopped
  db-tunnel:
    image: ${GHOSTUNNEL_IMAGE}
    labels: {spiffe.workload: db}
    user: "65534:65534"
    command:
      - server
      - --use-workload-api-addr=unix:///run/spire/api.sock
      - --use-workload-api-timeout=0
      - --listen=0.0.0.0:5432
      - --target=unix:/run/db/.s.PGSQL.5432
      - --allow-uri=spiffe://${td}/app
    volumes: ["agent-socket:/run/spire:ro", "db-socket:/run/db:ro"]
    networks: [mtls]
    restart: unless-stopped
volumes:
  server-data:
  agent-data:
  agent-socket:
  db-data:
  db-socket:
  app-db-socket:
    driver_opts: {type: tmpfs, device: tmpfs, o: "uid=65534,gid=65534,mode=0700"}
networks:
  spire:
  mtls:
  web:
` },
    ...serverFiles(i),
    { path: 'pki/root.crt', mode: 0o644, content: pem(i.rootPem) },
    { path: 'agent.conf', mode: 0o644, content: `agent {
  trust_domain = "${td}"
  server_address = "spire-server"
  server_port = "8081"
  data_dir = "/var/lib/spire/agent"
  socket_path = "/run/spire/api.sock"
  trust_bundle_path = "/run/pki/root.crt"
  join_token_file = "/run/join-token"
  log_level = "INFO"
}
plugins {
  KeyManager "disk" {
    plugin_data { directory = "/var/lib/spire/agent" }
  }
  NodeAttestor "join_token" {
    plugin_data {}
  }
  WorkloadAttestor "docker" {
    plugin_data {}
  }
}
health_checks {
  listener_enabled = true
  bind_address = "127.0.0.1"
  bind_port = "8080"
}
` },
    // "intruder" has a valid identity of this domain, and the database does not permit it.
    { path: 'entries.json', mode: 0o644, content: `${JSON.stringify({ entries: ['app', 'db', 'intruder'].map(entry) }, null, 2)}\n` },
    { path: 'app/Dockerfile', mode: 0o644, content: `FROM ${PYTHON_IMAGE}
WORKDIR /app
RUN uv pip install --system --no-cache fastapi==0.168.4 uvicorn==0.58.0 "psycopg[binary]==3.3.11"
COPY main.py .
USER 65534:65534
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
` },
    { path: 'app/main.py', mode: 0o644, content: `import os

import psycopg
from fastapi import FastAPI, HTTPException

app = FastAPI()


@app.get("/")
def visits():
    try:
        with psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=5) as db:
            db.execute("create table if not exists visits (id bigserial primary key, at timestamptz default now())")
            number = db.execute("insert into visits default values returning id").fetchone()[0]
            user = db.execute("select current_user").fetchone()[0]
            return {"visits": number, "database_user": user, "database_url": os.environ["DATABASE_URL"]}
    except psycopg.OperationalError as error:
        raise HTTPException(503, str(error))
` },
    { path: 'db/pg_hba.conf', mode: 0o644, content: `# TYPE  DATABASE  USER      METHOD. Only the unix socket: the tunnel is the one way in.
local   appdb     app       trust
local   all       postgres  peer
` },
    { path: 'db/init.sql', mode: 0o644, content: 'CREATE ROLE app LOGIN;\nCREATE DATABASE appdb OWNER app;\n' },
    { path: 'demo.sh', mode: 0o755, content: demoScript(td) },
  ];
}

const demoScript = (td: string): string => String.raw`#!/bin/sh
# Demo of Workload Identity. Made by PKI Manager.
#   ./demo.sh up       start the demo and run the check
#   ./demo.sh check    one permitted and four refused connections
#   ./demo.sh remove   remove the containers, the volumes, the app image and this folder
set -eu
cd "$(dirname "$0")"
P=${DEMO_FOLDER}
AGENT=${SPIRE_AGENT_IMAGE}
TUNNEL=${GHOSTUNNEL_IMAGE}
PSQL=${POSTGRES_IMAGE}
BAD=0
die() { echo "demo: $*" >&2; exit 1; }
if [ -f .env ]; then DEMO_PORT=$(sed -n 's/^DEMO_PORT=//p' .env); else DEMO_PORT=$(printenv DEMO_PORT || echo 18080); fi
case "$DEMO_PORT" in ''|0*|*[!0-9]*|??????*) die "DEMO_PORT must be a number from 1 to 65535";; esac
[ "$DEMO_PORT" -le 65535 ] || die "DEMO_PORT must be a number from 1 to 65535"
[ -f .env ] || echo "DEMO_PORT=$DEMO_PORT" > .env
server() { docker compose exec -T spire-server /opt/spire/bin/spire-server "$@"; }

up() {
  echo "Starting the identity server ..."
  [ -f secrets/join-token ] || (umask 077; : > secrets/join-token)
  docker compose up -d --quiet-pull --wait --wait-timeout 150 spire-server >/dev/null 2>&1 || { docker compose logs --no-color --tail 15 spire-server >&2; die "the identity server did not start"; }
  if ! server agent list -output json | grep -q '"path"'; then
    server token generate -spiffeID spiffe://${td}/host -ttl 600 -output json | sed 's/.*"value":"\([^"]*\)".*/\1/' > secrets/join-token
  fi
  server entry create -data - < entries.json >/dev/null 2>&1 || true   # they exist already after the first start
  echo "Starting the app, the database and their tunnels. The first time takes a minute or two ..."
  docker compose up -d --quiet-pull --build --wait --wait-timeout 300 >up.log 2>&1 || { tail -20 up.log >&2; die "the demo did not start"; }
  i=0
  until curl -fsS -m 5 "http://127.0.0.1:$DEMO_PORT/" >/dev/null 2>&1; do
    i=$((i+1)); [ $i -lt 60 ] || { docker compose logs --no-color --tail 5 >&2; die "the app cannot read the database"; }
    sleep 1
  done
}

result() { # wanted, got, text
  if [ "$1" = "$2" ]; then printf '  %-8s %s\n' "$2" "$3"; else printf '  %-8s %s   << WRONG: the correct result is %s\n' "$2" "$3" "$1"; BAD=1; fi
}
label() { [ -z "$1" ] || printf -- '--label=spiffe.workload=%s' "$1"; }
identity() { # label
  # shellcheck disable=SC2046  # no word when there is no label
  if docker run --rm $(label "$1") -v "$P"_agent-socket:/run/spire:ro --entrypoint /opt/spire/bin/spire-agent "$AGENT" api fetch x509 -socketPath /run/spire/api.sock -timeout 5s >/dev/null 2>&1; then echo ALLOWED; else echo REFUSED; fi
}
tunnel() { # label. A new tunnel to the database: ALLOWED, REFUSED (it has an identity) or NO-IDENTITY
  docker rm -f "$P-probe" >/dev/null 2>&1 || true
  # shellcheck disable=SC2046  # no word when there is no label
  docker run -d --name "$P-probe" --network "$P"_mtls $(label "$1") -v "$P"_agent-socket:/run/spire:ro "$TUNNEL" client --use-workload-api-addr=unix:///run/spire/api.sock --use-workload-api-timeout=5s \
    --listen=127.0.0.1:5432 --target=db-tunnel:5432 --verify-uri=spiffe://${td}/db >/dev/null
  got=NO-IDENTITY; i=0
  while [ $i -lt 40 ] && [ "$(docker inspect -f '{{.State.Running}}' "$P-probe")" = true ]; do
    if docker logs "$P-probe" 2>&1 | grep -qi 'listening'; then
      if docker run --rm --network "container:$P-probe" "$PSQL" psql -h 127.0.0.1 -U app appdb -tAc 'select 1' >/dev/null 2>&1; then got=ALLOWED; else got=REFUSED; fi
      break
    fi
    i=$((i+1)); sleep 0.5
  done
  docker rm -f "$P-probe" >/dev/null 2>&1 || true
  echo "$got"
}
direct() {
  if docker run --rm --network "$P"_mtls "$PSQL" psql "host=db-tunnel user=app dbname=appdb sslmode=require sslnegotiation=direct connect_timeout=5" -c 'select 1' >/dev/null 2>&1; then echo ALLOWED; else echo REFUSED; fi
}

check() {
  # Controls first: with the label of the app, the same probes must work. If not, a refusal proves nothing.
  [ "$(identity app)" = ALLOWED ] && [ "$(tunnel app)" = ALLOWED ] || die "the probes do not work, so the check says nothing. Look at: docker compose logs"
  echo
  if curl -fsS -m 10 "http://127.0.0.1:$DEMO_PORT/" >/dev/null 2>&1; then got=ALLOWED; else got=REFUSED; fi
  result ALLOWED "$got" "The app reads PostgreSQL. It has no password."
  result REFUSED "$(identity '')" "A container with no label asks for an identity."
  got=$(tunnel ''); [ "$got" != NO-IDENTITY ] || got=REFUSED
  result REFUSED "$got" "A tunnel with no identity connects to the database."
  result REFUSED "$(tunnel intruder)" "A program with a valid identity, but not the one of the app."
  result REFUSED "$(direct)" "A client with no certificate."
  echo
  [ $BAD = 0 ] || die "a result is wrong"
  echo "The app: http://localhost:$DEMO_PORT/ (on this machine)"
  echo "Remove the demo: $PWD/demo.sh remove"
}

remove() {
  docker rm -f "$P-probe" >/dev/null 2>&1 || true
  docker compose down -v --rmi local --remove-orphans
  D=$PWD
  case "$D" in */${DEMO_FOLDER}) cd /; rm -rf -- "$D"; echo "Removed the demo and $D";; *) echo "Removed the containers and volumes. The folder stays: $D";; esac
  echo "Select 'Remove demo' in PKI Manager too: it deletes the test domain and its keys."
}

[ $# = 1 ] || die "use: ./demo.sh up | check | remove"
case "$1" in
  up) up; check;;
  check) check;;
  remove) remove;;
  *) die "use: ./demo.sh up | check | remove";;
esac
`;
