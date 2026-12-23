---
id: TASK-292
title: 'Workload Identity release 1: guide and end-to-end test'
status: To Do
assignee: []
created_date: '2026-12-23T17:21:18Z'
labels:
  - workload-identity
dependencies:
  - TASK-291
decisions:
  - decision-20
priority: high
ordinal: 8000
workflow_history:
  - at: '2026-12-23T17:21:18Z'
    status: To Do
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The feature has one guide and a test with real software.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 One test starts SPIRE, PKI Manager and OpenBao and checks an identity against the domain root
- [ ] #2 The test runs in CI
- [ ] #3 docs/guides/workload-identity.md describes setup, backup, outage and downgrade
- [ ] #4 The API changes are in the API documentation
<!-- AC:END -->
