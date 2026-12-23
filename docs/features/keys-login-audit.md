---
title: Keys, login and audit
summary: Private keys live in OpenBao Transit, people log in with your identity provider, and each change is written to an audit log.
group: platform
order: 8
links:
  - label: How it works, with the table of where each key lives
    href: ../how-it-works.md
  - label: OIDC login
    href: ../operations/oidc.md
  - label: Keycloak setup
    href: ../operations/keycloak.md
  - label: Security advisories of the project
    href: https://github.com/oriolrius/pki-manager-web/security/advisories
---

## What you can do

- Keep every private key that PKI Manager makes in OpenBao Transit (the PKI Manager build of
  OpenBao, see [the key store](../about.md#the-key-store-my-fork-of-openbao-not-the-standard-openbao)).
  The database has certificates and key references, not keys. Cosmian KMS is no longer used.
- Let people log in with your identity provider through OIDC. The setup is tested with Keycloak.
- Reserve the sensitive actions of the web UI for the `admin` role: create, revoke and delete a
  CA, revoke and delete a certificate, manage integrations, and manage the SSH CAs, zones and
  fleet tokens.
- Read the audit log in the web UI (**Operations**, **Audit log**) or through the API. Each row has
  the time, the operation, the object, the result, the IP address and who did it: a person, an
  integration or an SSH token. You can filter by area, result, name, object and date.

## How it works

The browser logs in with the authorization code flow and PKCE. There is no client secret in the
browser. The backend checks each access token against the public keys of the identity provider.

The key of a CA signs certificates inside OpenBao. It leaves OpenBao in two cases only: to sign a
revocation list, in memory, and when an admin exports the CA as a keystore on a server that
allows it (`ALLOW_CA_KEY_EXPORT=true`, off by default). [How it works](../how-it-works.md) has the
full table.

A password for an exported file is never part of the address (URL), so it does not stay in
browser history or in server logs.

The audit log is a table in the database of PKI Manager. Each read of the log adds a row too, so the
page does not refresh by itself. The page hides these rows and the internal steps of the key store,
until you select their area. Rows that version 4.1.0 or an earlier version wrote can have no name: the
page shows "Not recorded".

## What it does not do

- It has no users and passwords of its own. Without an OIDC provider there is no login at all,
  which is for a test on your own machine only.
- It does not use a hardware security module (HSM) for its keys. Transit keys are software keys
  in the storage of OpenBao, encrypted by the OpenBao seal.
- It does not remove old rows of the audit log, and it does not protect the rows against a person who
  can write to the database file.
- Each person who can log in can read the audit log. It is not only for the `admin` role.
- It runs as one instance with one SQLite database. There is no cluster mode.
- It has no telemetry and no analytics.
