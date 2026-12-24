/**
 * run.sh: the public script of the install command (decision-020). It holds no secret and is the
 * same for all. It checks the machine before it uses the code, because a code works only once.
 */
export const INSTALL_SCRIPT = String.raw`#!/bin/sh
# PKI Manager: start an identity server (SPIRE) or the Workload Identity demo.
#
#   sh run.sh <folder> <address of PKI Manager> <code> [CA file of that address]
#
# <folder> is pki-manager-demo, or the one of an identity server, for example spire-corp-example.
#
# What it does:
#   1. checks curl, tar, Docker, Docker Compose, the port and the address of PKI Manager
#   2. sends the code, and gets the same files as "Download files" in the web UI
#   3. writes them below /opt/pki-manager (as root) or ~/pki-manager
#   4. runs "docker compose up" there (for the demo: ./demo.sh up)
set -eu

die() { echo "pki-manager: $*" >&2; exit 1; }
say() { echo "pki-manager: $*"; }

call() { # curl with the CA and the name of a test on one computer
  [ -z "$CA" ] || set -- --cacert "$CA" "$@"
  case "$URL" in
    http*://host.docker.internal:*) set -- --resolve "host.docker.internal:$(echo "$URL" | sed 's|^[a-z]*://[^:]*:\([0-9]*\).*|\1|'):127.0.0.1" "$@";;
    http://host.docker.internal*) set -- --resolve "host.docker.internal:80:127.0.0.1" "$@";;
    https://host.docker.internal*) set -- --resolve "host.docker.internal:443:127.0.0.1" "$@";;
  esac
  curl -sS --max-time 60 "$@"
}
port_is_free() { # 7: nothing listens there
  rc=0; curl -s -o /dev/null --noproxy '*' --max-time 3 "http://127.0.0.1:$1/" || rc=$?
  [ "$rc" = 7 ]
}

nobody_listens() { # on any address of this machine: the server opens the port on all of them
  ! cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -q ":$(printf '%04X' "$1") [0-9A-F]*:0000 0A" && port_is_free "$1"
}

main() {
  [ $# -ge 3 ] || die "use: sh run.sh <folder> <address of PKI Manager> <code> [CA file]"
  FOLDER=$1; URL=$2; CODE=$3; CA=
  [ $# -lt 4 ] || CA=$4
  case "$FOLDER" in *[!a-z0-9-]*) KIND=;; pki-manager-demo) KIND=demo;; spire-?*) KIND=server;; *) KIND=;; esac
  [ -n "$KIND" ] || die "the first word must be the folder: pki-manager-demo or spire-..."
  case "$URL" in https://*|http://host.docker.internal|http://host.docker.internal[:/]*) ;; *) die "the address must start with https://";; esac
  [ -z "$CA" ] || [ -r "$CA" ] || die "cannot read the CA file $CA"

  for tool in curl tar docker; do command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed"; done
  docker info >/dev/null 2>&1 || die "no answer from Docker. Start it, or run this command with a user that can use Docker"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is not installed (docker compose)"
  if [ "$(id -u)" = 0 ]; then BASE=/opt/pki-manager; else BASE=$HOME/pki-manager; fi
  if [ "$KIND" = demo ]; then
    ! docker info --format '{{.SecurityOptions}}' | grep -q rootless || die "the demo does not work with rootless Docker"
    [ -z "$(docker ps -aq --filter label=com.docker.compose.project=pki-manager-demo)" ] || die "a demo is on this machine already. Remove it first: demo.sh remove, in its folder"
    [ ! -e "$BASE/pki-manager-demo" ] || die "$BASE/pki-manager-demo exists already. Look at it, and remove it first"
    PORT=$(printenv DEMO_PORT || echo 18080)
    case "$PORT" in ''|0*|*[!0-9]*|??????*) die "DEMO_PORT must be a number from 1 to 65535";; esac
    [ "$PORT" -le 65535 ] || die "DEMO_PORT must be a number from 1 to 65535"
    port_is_free "$PORT" || die "port $PORT is in use. Set another one: DEMO_PORT=18090"
  elif ! nobody_listens 8081; then
    # Our own server is there when the token changes. Any other program is a problem.
    [ -n "$(docker ps -q --filter publish=8081 --filter label=com.docker.compose.service=spire-server --filter "label=com.docker.compose.project=$FOLDER")" ] || die "port 8081 is in use by a different program or a different identity server"
  fi
  call -f -o /dev/null "$URL/api/v1/install/run.sh" || die "cannot reach PKI Manager at $URL. If it has a private TLS certificate, give its CA file as the last word"

  umask 077
  mkdir -p "$BASE"
  TMP=$(mktemp -d "$BASE/.new.XXXXXX")
  STATUS=$(printf '%s' "$CODE" | call -o "$TMP/kit.tar" -w '%{http_code}' -H 'Content-Type: text/plain' --data-binary @- "$URL/api/v1/install/redeem") || STATUS=0
  if [ "$STATUS" != 200 ]; then
    WHY=$(head -c 500 "$TMP/kit.tar" 2>/dev/null || true); rm -r "$TMP"
    die "PKI Manager refused the code: $WHY"
  fi
  if [ "$(tar -tf "$TMP/kit.tar" | head -n 1 | cut -d / -f 1)" != "$FOLDER" ]; then
    rm -r "$TMP"; die "the code is not for $FOLDER. Make a new command in PKI Manager"
  fi
  tar -xpf "$TMP/kit.tar" -C "$BASE"
  rm -r "$TMP"
  cd "$BASE/$FOLDER"
  say "the files are in $BASE/$FOLDER"

  if [ "$KIND" = demo ]; then exec ./demo.sh up; fi
  say "starting the identity server"
  if ! docker compose up -d --quiet-pull --wait --wait-timeout 150; then
    docker compose logs --no-color --tail 20 >&2
    die "the identity server is not healthy. Its log is above. Try again: cd $BASE/$FOLDER && docker compose up -d"
  fi
  say "the identity server runs. Make a backup of its volume: see the guide"
}

# The last line starts the work, so a download that stops half-way does nothing.
main "$@" </dev/null
`;
