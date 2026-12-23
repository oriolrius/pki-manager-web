---
id: decision-020
title: 020 - SPIFFE control plane with SPIRE as the issuer
date: '2026-12-23T17:21:16Z'
status: Accepted
---
## Context

<!-- SECTION:CONTEXT:BEGIN -->
Applications that call each other need an identity. Today PKI Manager can issue a client certificate, and in Kubernetes cert-manager keeps its key and renews it. In other places the application or its operator keeps the key and renews the certificate. SPIFFE defines short-lived identities (`spiffe://<domain>/<name>`) and SPIRE is its reference implementation: a server that signs, and an agent on each host that recognises a program and gives it a certificate, for one hour by default.

Facts that set the choice (checked on 2026-12-23 with SPIRE 1.17.0):

- SPIRE can use an external root through its `vault` UpstreamAuthority plugin. The plugin uses two HTTP routes: `auth/token/lookup-self` and `root/sign-intermediate`.
- PKI Manager has root CAs only. It cannot sign an intermediate CA.
- OpenBao has no SPIFFE issuer that PKI Manager needs: Transit signs, and that is sufficient.
- SPIRE has no web UI in its distribution. Its settings, join steps and rules are files and commands. This is the part that is difficult for a new user.
<!-- SECTION:CONTEXT:END -->

## Decision

<!-- SECTION:DECISION:BEGIN -->
PKI Manager becomes the **control plane** for SPIRE: it owns the root of each trust domain, signs the intermediate of the SPIRE server, makes the deployment files, and shows the state in one UI area, **Workload Identity**. SPIRE stays the issuer of the identities. The OpenBao fork does not change.

1. **Order.** Release 1: domain and signing. Release 2: demo and install codes. Later: hosts and workloads, Kubernetes and k0s, change of the root.
2. **Purpose of a CA.** Each CA has a purpose: general, SPIFFE root or SPIFFE node CA. A SPIFFE CA signs only through the internal SPIFFE profiles. The check is in the key store service, so it covers the UI, the bulk operations, REST, the external API, SCEP and renewal.
3. **Always a new root.** A trust domain gets its own new RSA root, not exportable. An existing CA cannot become the root of a domain.
4. **Intermediate profile.** `CA:TRUE, pathlen:0`, keyCertSign and cRLSign, one URI name `spiffe://<domain>`, at most 7 days. Only the public key comes from the CSR.
5. **Transport.** The two routes of the `vault` plugin, below `/api/v1/external/spire`. A token of the integration kind `spire` belongs to one domain and works on no other external route.
6. **Truth.** SPIRE is the truth for agents and rules. PKI Manager reads them on demand and keeps no copy.
7. **Control of SPIRE.** PKI Manager can have administrator access to a SPIRE server. It is off by default and set for each domain. Without it, signing and the demo continue to work.
8. **Installation.** `curl | sudo sh` is the main path from release 2, always with "View script" and "Download files" next to it. The code in the command works once, for 30 minutes.
9. **No login.** When OIDC is off, the area refuses changes unless a variable permits it. Reads stay open, as in the rest of the UI. The SSH CA is different: it refuses reads too.
10. **Name.** The menu shows "Workload Identity"; the SPIRE words are in small text.
<!-- SECTION:DECISION:END -->

## Consequences

<!-- SECTION:CONSEQUENCES:BEGIN -->
- A compromise of PKI Manager, or of its OpenBao, is a compromise of each trust domain below it. This is already true for each CA that it has.
- When SPIRE cannot get a new intermediate, the identities stop at its end date. The UI must show this date.
- A version of PKI Manager without the purpose column can sign normal certificates with a domain root. Stop and archive the domains before a downgrade.
- The rules and agents are in the data volume of SPIRE. A backup of PKI Manager does not contain them.
- Two SPIRE servers for one domain and federation are not in this decision.
- The CLI and the Ansible collection do not manage domains yet.
<!-- SECTION:CONSEQUENCES:END -->

## Alternatives

<!-- SECTION:ALTERNATIVES:BEGIN -->
| Option | Result |
|---|---|
| **Use an intermediate of an existing CA** | Rejected. That CA can also sign other certificates, so it can sign an identity outside SPIRE |
| **PKI Manager issues the SVIDs itself, without SPIRE** | Rejected. The recognition of a program on its host is the difficult and important part, and SPIRE has it |
| **SPIRE with its own root on disk, no PKI Manager** | Works, but the root key is outside OpenBao, and there is no record of what it signed |
| **OpenBao PKI engine as the upstream** | Rejected. A second place with CA keys and policies, next to the CAs of PKI Manager |
| **Keycloak as the identity issuer** | Rejected for this purpose. It gives tokens to people and clients, it does not recognise a program on a host. It can accept SPIFFE identities later |
| **PKI Manager as control plane, SPIRE as issuer** | **Chosen** |
<!-- SECTION:ALTERNATIVES:END -->

