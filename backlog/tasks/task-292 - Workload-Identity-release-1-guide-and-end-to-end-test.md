---
id: TASK-292
title: 'Workload Identity release 1: guide and end-to-end test'
status: In Progress
assignee: []
created_date: '2026-12-23T17:21:18Z'
updated_date: '2026-12-23T17:48:17Z'
field_updated_at:
  status: '2026-12-23T17:48:17.971Z'
  content: '2026-12-23T17:48:17.971Z'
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
  - at: '2026-12-23T17:48:17Z'
    from: To Do
    status: In Progress
    checked: {ac: [1, 3, 4]}
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The feature has one guide and a test with real software.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 One test starts SPIRE, PKI Manager and OpenBao and checks an identity against the domain root
- [ ] #2 The test runs in CI
- [x] #3 docs/guides/workload-identity.md describes setup, backup, outage and downgrade
- [x] #4 The API changes are in the API documentation
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Committed on feat/workload-identity. Tests: spire.integration.test.ts, spiffe.test.tsx, tests/spiffe/e2e.sh (SPIRE 1.17.0). The CI workflow is .github/workflows/spiffe.yml; criterion 2 stays open until its first run.
<!-- SECTION:NOTES:END -->
