---
id: TASK-290
title: 'SPIRE upstream signing: domains, tokens and the two plugin routes'
status: Done
assignee: []
created_date: '2026-12-23T17:21:16Z'
updated_date: '2026-12-23T17:48:17Z'
field_updated_at:
  status: '2026-12-23T17:48:17.794Z'
  content: '2026-12-23T17:48:17.794Z'
labels:
  - workload-identity
dependencies:
  - TASK-289
decisions:
  - decision-20
priority: high
ordinal: 6000
workflow_history:
  - at: '2026-12-23T17:21:17Z'
    status: To Do
  - at: '2026-12-23T17:48:17Z'
    from: To Do
    status: Done
    checked: {ac: [1, 2, 3, 4, 5]}
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A SPIRE server gets its intermediate CA from PKI Manager through its vault plugin.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 SPIRE 1.17.0 starts with the vault plugin and gets an intermediate below the domain root
- [x] #2 The intermediate has CA:TRUE, pathlen:0, one URI name of the domain and at most 7 days
- [x] #3 A spire token works only for its own domain and on no other external route
- [x] #4 Each signature, accepted or refused, has an audit row
- [x] #5 With OIDC off, domain changes are refused unless a variable permits them
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Committed on feat/workload-identity. Tests: spire.integration.test.ts, spiffe.test.tsx, tests/spiffe/e2e.sh (SPIRE 1.17.0). Guide: docs/guides/workload-identity.md
<!-- SECTION:NOTES:END -->
