---
security_evidence:
  review_areas: [runtime, delivery, ai]
  reviewed_artifacts:
    - src/app.js
    - src/model-history-search.js
    - src/model-operations/service.js
    - src/model-profile-request/service.js
    - docs/api/openapi.json
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Model Operations history and effective routing readback

## Summary

Expose bounded filtering and paging over the operator's model operation and
permission-profile request histories. Pass through the Platform-owned
effective routing source for the exact configuration revision and digest.

## Classification

Broker owner maintenance under `model-operations-broker-readback`. The
existing Model Operations walkthrough records the approved user-facing scope.

## Ownership

Broker owns its history and filters over the authenticated caller and operator
scope. Platform owns configuration, effective inheritance and provider
mutation. Console consumes the projected reads and retains exact request
reference lookup. The change adds no provider invocation or approval authority.

## Root Cause

History reads previously returned only continuation pages, without collection-level search or status filters. Console also lacked a verified effective route source.

## Source Changes

Evaluate the accepted history queries across the permitted records before
slicing the requested page. Validate the status filters and forbid invalid
continuation positions. Propagate the effective route projection only when
it matches the requested configuration. Current command ownership and
retained receipt identity continue to apply.

## Artifact And Deployment Evidence

The Broker tests cover filtering, paging, original records and caller scope.
The isolated Console and Broker rehearsal exercised both history registers
against disposable stores. The connected Platform readback covered inherited
routing, a new saved revision and restoration of the retained configuration.

## Live Verification

Smoke the authenticated histories and effective routing readback through
Console after the exact composed revisions are accepted. The prior accepted
composition is the rollback reference. This change needs no data migration.

## Follow-Up

Keep the installed-model verification and published inventory with the operating evidence.
