---
id: TASK-294
title: 'Workload Identity demo: one permitted and four refused calls'
status: In Progress
assignee: []
created_date: '2026-12-23T17:21:19Z'
updated_date: '2026-12-23T18:20:14Z'
field_updated_at:
  status: '2026-12-23T18:20:14.007Z'
  content: '2026-12-23T18:20:14.007Z'
labels:
  - workload-identity
dependencies:
  - TASK-293
decisions:
  - decision-20
priority: medium
ordinal: 10000
workflow_history:
  - at: '2026-12-23T17:21:20Z'
    status: To Do
  - at: '2026-12-23T18:20:14Z'
    from: To Do
    status: In Progress
    checked: {ac: [1, 2, 3]}
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A new user sees the value of the feature with one command, before the setup of a real domain.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 One command starts the demo and prints one permitted and four refused results
- [x] #2 The application reads PostgreSQL with no password
- [x] #3 One command removes all that the demo made
- [ ] #4 A test in CI runs the demo with real SPIRE, PKI Manager and OpenBao
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
The demo page, demo.sh up|check|remove and tests/spiffe/install.sh. The workflow is ready; criterion 4 stays open until its first run in CI.
<!-- SECTION:NOTES:END -->
