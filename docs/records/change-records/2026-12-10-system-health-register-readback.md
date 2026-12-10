---
security_evidence:
  review_areas: [runtime, delivery, ai]
  reviewed_artifacts:
    - src/agent-console/service.js
    - src/advisor-work-instructions.js
    - contracts/agent-console/manifest.json
    - src/proposal-workflow/register.js
    - docs/api/openapi.json
  findings: []
  risks: []
  workstreams: [WS-007]
---

# System Health troubleshooting and Proposal register readback

## Summary

Add selected-service troubleshooting and exact status-count readback for
the Proposal register in the existing Broker.

## Classification

Broker owner maintenance under `system-health-broker-release`. The
dependent Console and Platform changes use the existing composed release.

## Ownership

Platform owns service observations and model routing. CGG owns context
admission. The Broker owns session dispatch and Proposal register results.

## Root Cause

The general assistant task had no bound, read-only service scope. The
existing register result also lacked grouped counts over the selected
source and search criteria.

## Source Changes

Bind System Health troubleshooting to the selected service, its canonical
reference, and a read-only advisor scope. Validate the task before CGG
admission and model dispatch. Reject editable fields and mismatched
references. The operator starts each request. The route grants no recovery
commands or approval authority. Operational details pass through existing
bounded context admission and are excluded from the activity projection.
Use the read-only reply instructions for this task. Diagram and tree edit
instructions consumed local model context even for a short service question.

Provide Proposal status counts over the complete selected register and
allow a bounded count-only read. Keep the search and proposal source
criteria intact when a status filter changes. Existing delivery and
approval commands retain their owner checks.

## Artifact And Deployment Evidence

Build the exact Broker revision through its existing owner pipeline.
Publish it through the existing composed Console acceptance and activation.
Retain the prior accepted composition as the rollback reference.

## Live Verification

Check allowed troubleshooting, the read-only scope rejection, and the
original Proposal criteria through the normal Console routes.

## Follow-Up

Record connected rehearsal, exact-source Security review and live readback
with the release evidence.
