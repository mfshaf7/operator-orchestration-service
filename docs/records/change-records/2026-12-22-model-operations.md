---
security_evidence:
  review_areas: [identity, secrets, delivery, runtime]
  reviewed_artifacts:
    - src/agent-console/clients.js
    - src/agent-console/service.js
    - src/advisor-work-instructions.js
    - test/agent-console-clients.test.js
    - test/agent-console-service.test.js
    - src/app.js
    - src/model-operations/service.js
    - src/model-profile-request/store.js
    - src/revision-reader.js
    - contracts/model-profile-request/prepared.schema.json
    - test/model-operations.test.js
    - test/model-profile-preparation.test.js
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Model Operations history and profile preparation

## Summary

On 22 December 2026 the service added a summary view for operation history
and aligned the profile description limit with final submission.

## Classification

Runtime and API maintenance within existing operator and service permissions.
The default response remains the full record for existing clients.

## Ownership

Operator Orchestration Service owns caller checks, history and request
preparation. Platform owns the model policy. The Console displays results.

## Root Cause

History included full records for a list and reread the journal for details.
A small test journal hid the cost. Profile preparation also accepted a longer
description than the final request could store.

Ordinary questions also carried editor instructions. A routed failure used
the same denial flag as an access refusal, hiding the actual outcome.

## Source Changes

Keep full editing instructions for bound drafts and the workflow guide for
questions. Classify a gateway failure only with matching task, selection,
audit and outcome evidence. Preserve denial and unknown completion without
automatic dispatch. Provider selection and admission remain unchanged.

Read one verified journal revision, scope the list to the caller and
operator, and copy the selected record. A changed revision invalidates
the read. Writes still load the private file under the transaction lock.
The request description limit is 1,000 characters before context admission.
See the [operator guide](../../operations/model-operations-operator-surface.md).

## Artifact And Deployment Evidence

This record covers source and isolated verification. The local release
requires a separate review of the merged revisions before activation.
Restore the earlier Console reader before reverting the service. The
journal format is unchanged.

## Live Verification

An isolated service returned the same 105 authorized operations at page
sizes of 25, 50 and 100. A different caller was refused. Damaged history
failed closed and the original became readable after restoration. Installed
readiness and real provider calls remain separate checks.

## Follow-Up

Verify the installed history, access checks and profile preparation with
the Console release. Keep provider credentials out of history and logs.
