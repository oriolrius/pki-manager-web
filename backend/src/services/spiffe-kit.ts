/**
 * The files of a SPIRE server for one trust domain (decision-020). A pure function: the page,
 * the download and the install script show the same text.
 */
import { createHash } from 'node:crypto';

export const SPIRE_SERVER_IMAGE = 'ghcr.io/spiffe/spire-server:1.17.0@sha256:1bce841998c45ed3a826056f4d388aa3efa51bd199a5ccf783d337c75ffa2778';
export const SPIRE_PORT = 8081;

export interface KitFile {
  path: string;
  content: string;
  /** 0600 for a secret, 0644 for the others: SPIRE runs as another user. */
  mode: number;
}

export interface ServerKitInput {
  trustDomain: string;
  /** Base address of PKI Manager, as the SPIRE server reaches it. */
  pkiUrl: string;
  /** CA of that address, when it is not a public one. */
  pkiTlsCaPem?: string | null;
  nodeCaPem: string;
  token: string;
}

/**
 * The folder and the Compose project of a server: `corp.example` gives `spire-corp-example`.
 * The other names get a part of their hash, because `corp-example` must not use the volume of
 * `corp.example`, and because a path in the archive has 100 bytes at most.
 */
export function folderOf(domain: string): string {
  const slug = domain.replace(/[^a-z0-9]+/g, '-');
  if (domain.length <= 50 && /^[a-z0-9]+(?:\.[a-z0-9]+)*$/.test(domain)) return `spire-${slug}`;
  // Two dashes: a name of the first form, for example `corp.example.<hash>`, cannot give the same text.
  return `spire--${slug.slice(0, 40)}-${createHash('sha256').update(domain).digest('hex').slice(0, 10)}`;
}

export const pem = (text: string): string => `${text.trim()}\n`;

/** server.conf and the files that it names: the same for a domain and for the demo. */
export function serverFiles(i: ServerKitInput): KitFile[] {
  const files: KitFile[] = [
    { path: 'server.conf', mode: 0o644, content: `server {
  bind_address = "0.0.0.0"
  bind_port = "${SPIRE_PORT}"
  trust_domain = "${i.trustDomain}"
  data_dir = "/var/lib/spire/server"
  log_level = "INFO"
  # One log line with type=audit for each request to this server: agents, entries and identities.
  audit_log_enabled = true
  audit_log_exclude_agent_sync = true
  ca_key_type = "ec-p256"
  ca_ttl = "168h"
  default_x509_svid_ttl = "1h"
  agent_ttl = "24h"
  # The identity that PKI Manager uses to manage hosts and workloads. Nothing gets it today.
  admin_ids = ["spiffe://${i.trustDomain}/pki-manager"]
}
plugins {
  DataStore "sql" {
    plugin_data {
      database_type = "sqlite3"
      connection_string = "/var/lib/spire/server/datastore.sqlite3"
    }
  }
  KeyManager "disk" {
    plugin_data { keys_path = "/var/lib/spire/server/keys.json" }
  }
  # Hosts join with a one-time token of this server ...
  NodeAttestor "join_token" {
    plugin_data {}
  }
  # ... or with a certificate of the node CA of this domain.
  NodeAttestor "x509pop" {
    plugin_data {
      ca_bundle_path = "/run/pki/node-ca.crt"
      agent_path_template = "/{{ .PluginName }}/{{ .Subject.CommonName }}"
    }
  }
  # The root of the domain is in PKI Manager. It signs one intermediate CA for 7 days.
  UpstreamAuthority "vault" {
    plugin_data {
      vault_addr = "${i.pkiUrl}/api/v1/external/spire"
      pki_mount_point = "td/${i.trustDomain}"
${i.pkiTlsCaPem ? '      ca_cert_path = "/run/pki/pki-manager-tls-ca.crt"\n' : ''}      token_auth {}
    }
  }
}
health_checks {
  listener_enabled = true
  bind_address = "127.0.0.1"
  bind_port = "8080"
}
` },
    { path: 'pki/node-ca.crt', mode: 0o644, content: pem(i.nodeCaPem) },
    { path: 'secrets/token.env', mode: 0o600, content: `VAULT_TOKEN=${i.token}\n` },
  ];
  if (i.pkiTlsCaPem) files.push({ path: 'pki/pki-manager-tls-ca.crt', mode: 0o644, content: pem(i.pkiTlsCaPem) });
  return files;
}

export function serverKit(i: ServerKitInput): KitFile[] {
  const files: KitFile[] = [
    { path: 'compose.yaml', mode: 0o644, content: `# SPIRE server of the trust domain ${i.trustDomain}. Made by PKI Manager.
# Start: docker compose up -d
name: ${folderOf(i.trustDomain)}
services:
  spire-server:
    image: ${SPIRE_SERVER_IMAGE}
    command: ["-config", "/etc/spire/server/server.conf"]
    # VAULT_TOKEN: the token of this domain in PKI Manager.
    env_file: ./secrets/token.env
    volumes:
      - ./server.conf:/etc/spire/server/server.conf:ro
      - ./pki:/run/pki:ro
      # The hosts, the rules and the signing key of SPIRE. Make a backup of this volume.
      - server-data:/var/lib/spire/server
    ports: ["${SPIRE_PORT}:${SPIRE_PORT}"]
    extra_hosts: ["host.docker.internal:host-gateway"]
    healthcheck:
      test: ["CMD", "/opt/spire/bin/spire-server", "healthcheck"]
      interval: 5s
      retries: 24
    # The first start needs PKI Manager. Docker tries again until it answers.
    restart: unless-stopped
volumes:
  server-data:
` },
    ...serverFiles(i),
  ];
  return files;
}
