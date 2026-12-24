---
title: Workload identity (SPIFFE)
summary: PKI Manager signs the intermediate CA of a SPIRE server, so that your programs get short-lived identities in place of passwords.
group: automation
order: 9
links:
  - label: "Guide: give programs an identity"
    href: ../guides/workload-identity.md
  - label: Why SPIRE is the issuer (decision-020)
    href: ../../backlog/decisions/decision-020%20-%20SPIFFE-control-plane-with-SPIRE-as-the-issuer.md
---

## What you can do

- Create a domain (a SPIFFE trust domain) with its own root.
- Start a SPIRE server below that root with one command, or download the same files. Both use Docker Compose.
- Run a demo on one machine: an app reads PostgreSQL with no password, and four other clients are refused.
- See the date when the identities stop if the server does not renew, the signing history, and the
  requests that PKI Manager refused.
- See who did what in a domain: people, the first signature, the renewals and the refused requests.
- Change the token of the server without a stop, stop the signing, or archive the domain.

## How it works

SPIRE is a different program, and it gives the identities. PKI Manager is its certificate authority.
The SPIRE server asks for an intermediate CA that is valid for 7 days, with the `vault` plugin of
SPIRE. PKI Manager checks the token and the name of the domain, takes only the public key from the
request, and OpenBao signs the certificate with the root key.

The root key cannot be exported. The key store refuses all other work for it: it signs no server
certificate and no certificate for a different integration.

If PKI Manager is off, SPIRE continues to give identities until the end of its intermediate.

## What it does not do

- It does not install agents, and it does not manage hosts or programs. You use the commands of SPIRE.
- It does not give identities itself. Without a SPIRE server, there are none.
- It has files for Docker Compose, not for Kubernetes.
- It cannot revoke an intermediate CA, because SPIFFE programs do not read a CRL. The limit is its life of 7 days.
