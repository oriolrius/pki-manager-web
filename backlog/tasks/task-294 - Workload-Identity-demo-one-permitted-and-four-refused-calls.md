---
id: TASK-294
title: 'Workload Identity demo: one permitted and four refused calls'
status: To Do
assignee: []
created_date: '2026-12-23T17:21:19Z'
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
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A new user sees the value of the feature with one command, before the setup of a real domain.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 One command starts the demo and prints one permitted and four refused results
- [ ] #2 The application reads PostgreSQL with no password
- [ ] #3 One command removes all that the demo made
- [ ] #4 A test in CI runs the demo with real SPIRE, PKI Manager and OpenBao
<!-- AC:END -->
