---
id: TASK-290
title: 'SPIRE upstream signing: domains, tokens and the two plugin routes'
status: To Do
assignee: []
created_date: '2026-12-23T17:21:16Z'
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
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A SPIRE server gets its intermediate CA from PKI Manager through its vault plugin.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 SPIRE 1.17.0 starts with the vault plugin and gets an intermediate below the domain root
- [ ] #2 The intermediate has CA:TRUE, pathlen:0, one URI name of the domain and at most 7 days
- [ ] #3 A spire token works only for its own domain and on no other external route
- [ ] #4 Each signature, accepted or refused, has an audit row
- [ ] #5 With OIDC off, domain changes are refused unless a variable permits them
<!-- AC:END -->
