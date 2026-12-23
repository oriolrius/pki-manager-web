---
id: TASK-291
title: 'Workload Identity pages: Overview, New domain and Domain'
status: Done
assignee: []
created_date: '2026-12-23T17:21:17Z'
updated_date: '2026-12-23T17:48:17Z'
field_updated_at:
  status: '2026-12-23T17:48:17.881Z'
  content: '2026-12-23T17:48:17.881Z'
labels:
  - workload-identity
dependencies:
  - TASK-290
decisions:
  - decision-20
priority: high
ordinal: 7000
workflow_history:
  - at: '2026-12-23T17:21:18Z'
    status: To Do
  - at: '2026-12-23T17:48:17Z'
    from: To Do
    status: Done
    checked: {ac: [1, 2, 3, 4]}
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A user creates a domain in the UI, downloads the server files and sees when the identities stop.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 A user creates a domain, downloads a Compose kit and starts SPIRE without a manual change of the files
- [x] #2 The Domain page shows the current intermediate, the signing history and the date when identities stop
- [x] #3 The dashboard shows the stop date
- [x] #4 CA and Integrations pages show the link to the domain and do not offer the refused actions
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Committed on feat/workload-identity. Tests: spire.integration.test.ts, spiffe.test.tsx, tests/spiffe/e2e.sh (SPIRE 1.17.0). Checked in a headless browser with a real SPIRE server.
<!-- SECTION:NOTES:END -->
