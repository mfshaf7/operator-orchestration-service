---
security_evidence:
  review_areas: [identity, secrets, delivery, runtime]
  reviewed_artifacts:
    - src/model-operations/selection-evidence.js
    - src/model-operations/contracts.js
    - src/agent-console/clients.js
    - src/delivery-art/source-realization.js
    - src/refinement/service.js
    - src/source-authoring/editor-assistant.js
    - src/source-authoring/prototype-realization.js
    - src/work-design/service.js
    - test/model-operations.test.js
    - test/agent-console-clients.test.js
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Identify unassigned AI tasks

## Summary

Explain how to select a model when the gateway confirms it sent no request.

## Classification

Maintenance of the existing model routing contract and failure reporting.

## Ownership

The service validates the gateway response. Platform owns routing and the
Console presents the result.

## Root Cause

Selecting no model was ambiguous and users could mistake missing setup for
a temporary outage.

## Source Changes

Expose the managed routing behavior in the registry. Require an audited
denial for the correct task with no attempts before showing setup guidance.
Keep the existing caller checks and preserve the identity of earlier requests.
See the [operator guide](../../operations/model-operations-operator-surface.md).

## Artifact And Deployment Evidence

Review the merged service, Platform and Console together before installation.
Restore all three to the previous reviewed versions together on rollback.

## Live Verification

An isolated copy of the configuration passed assignment, inheritance and
restore checks using the Console client and gateway. Installed provider
responses require separate verification after deployment.

## Follow-Up

Check live task assignments and retained operation history without sending
a duplicate request. No credentials or provider replies belong in this record.
