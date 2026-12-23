---
id: TASK-289
title: 'SPIFFE CA purpose: a domain CA signs only through internal profiles'
status: Done
assignee: []
created_date: '2026-12-23T17:21:16Z'
updated_date: '2026-12-23T19:58:52Z'
field_updated_at:
  status: '2026-12-23T17:48:24.043Z'
  content: '2026-12-23T19:58:52.228Z'
labels:
  - workload-identity
dependencies: []
decisions:
  - decision-20
priority: high
ordinal: 5000
workflow_history:
  - at: '2026-12-23T17:21:16Z'
    status: To Do
  - at: '2026-12-23T17:48:24Z'
    from: To Do
    status: Done
    checked: {ac: [1, 2, 3, 4]}
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A CA of a trust domain must not issue normal certificates. Each CA gets a purpose, and one check in the key store service applies it to all the paths.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 UI, bulk, REST, external API, SCEP and renewal cannot issue from a SPIFFE CA, with one negative test for each path
- [x] #2 The key of a SPIFFE CA cannot be exported, and the CA cannot be revoked or deleted outside the domain flow
- [x] #3 Only the integration kind spire can be bound to a SPIFFE CA
- [x] #4 CAs that exist before the migration keep their behaviour
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Committed on feat/workload-identity. Tests: spire.integration.test.ts (one negative test for each issue path), e2e: tests/spiffe/e2e.sh.
<!-- SECTION:NOTES:END -->
