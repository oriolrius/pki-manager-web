---
id: TASK-291
title: 'Workload Identity pages: Overview, New domain and Domain'
status: To Do
assignee: []
created_date: '2026-12-23T17:21:17Z'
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
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A user creates a domain in the UI, downloads the server files and sees when the identities stop.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A user creates a domain, downloads a Compose kit and starts SPIRE without a manual change of the files
- [ ] #2 The Domain page shows the current intermediate, the signing history and the date when identities stop
- [ ] #3 The dashboard shows the stop date
- [ ] #4 CA and Integrations pages show the link to the domain and do not offer the refused actions
<!-- AC:END -->
