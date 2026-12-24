---
id: TASK-293
title: 'Install codes: one command to start an identity server'
status: Done
assignee: []
created_date: '2026-12-23T17:21:18Z'
updated_date: '2026-12-23T18:20:13Z'
field_updated_at:
  status: '2026-12-23T18:20:13.911Z'
  content: '2026-12-23T18:20:13.911Z'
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
  - at: '2026-12-23T18:20:13Z'
    from: To Do
    status: Done
    checked: {ac: [1, 2, 3, 4]}
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A code that works once replaces the manual copy of files and tokens.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 A code works once and for 30 minutes, and the database has only its hash
- [x] #2 View script and Download files give the same result as the command
- [x] #3 The script checks Docker, port and TLS before it uses the code
- [x] #4 The page refuses a loopback address and explains a private TLS certificate
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
One command (run.sh with a one-time code) or a download starts the identity server. Both use one archive. Tests: install.integration.test.ts and tests/spiffe/install.sh with a private TLS certificate.
<!-- SECTION:NOTES:END -->
