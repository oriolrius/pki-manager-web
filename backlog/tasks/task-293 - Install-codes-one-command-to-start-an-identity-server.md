---
id: TASK-293
title: 'Install codes: one command to start an identity server'
status: To Do
assignee: []
created_date: '2026-12-23T17:21:18Z'
labels:
  - workload-identity
dependencies:
  - TASK-292
decisions:
  - decision-20
priority: medium
ordinal: 9000
workflow_history:
  - at: '2026-12-23T17:21:19Z'
    status: To Do
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A code that works once replaces the manual copy of files and tokens.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A code works once and for 30 minutes, and the database has only its hash
- [ ] #2 View script and Download files give the same result as the command
- [ ] #3 The script checks Docker, port and TLS before it uses the code
- [ ] #4 The page refuses a loopback address and explains a private TLS certificate
<!-- AC:END -->
