---
security_evidence:
  review_areas: [identity, delivery, runtime]
  workstreams: [WS-007]
  findings: []
  risks: []
  reviewed_artifacts:
    - src/project-runtime/management.js
    - src/project-runtime/runtime.js
    - src/platform-operation/provider-client.js
    - docs/api/openapi.json
  notes: Caller and project scope are checked before each read or control. Reset uses the exact stopped instance confirmation and Platform reconciles the retained operation.
---

# Expose admitted project instance controls through Broker

## Summary

Delivery #1423 gives the authorized Prototype and Delivery runtime surfaces
access to retained instance pages, selected logs, and the result of an
original instance control. Reset names the confirmed stopped data volume.

## Classification

Shared project runtime source in Epic #1384 Feature #1403. The Landing Unit
is `change-8d65404f-c480-4be6-854d-eca3d65fb219` and uses
`feature_single_landing_unit`.

## Ownership

Broker checks the caller, operator and source session before projecting an
instance or log. Platform owns runtime admission, the instance journal,
data volume selection and lifecycle outcomes. Console owns review and
confirmation in its following source group.

## Root Cause

The existing Broker instance adapter supported Stop and Resume and could
only read the selected project's current operation. Platform PR #399
adds the owner capabilities for paged instances, bounded selected logs,
confirmed Reset and idle Stop.

## Source Changes

- Extend the current instance adapter and API contract for both existing
  source surfaces. Keep the ordinary instance read compatible. Return the
  confirmation revision only when requested for current editable access.
- Bind paging to the selected installation and recheck project access
  before including a row. Bind logs to the exact saved operation and
  stream. Omit source projection and caching for log responses.
- Retain the original stable control command on Platform. A pending
  acknowledgement and owner-confirmed outcome remain distinct. Historical
  confirmed Reset results preserve the original receipt.

## Artifact And Deployment Evidence

This change supplies source for the approved Platform, Broker and Console
sequence. The accepted release still requires exact composition and Security
qualification. The baseline
[Delivery runtime custody review](https://github.com/mfshaf7/security-architecture/blob/main/docs/reviews/components/2026-11-29-delivery-project-runtime-custody.md)
defines the existing caller, operator and project boundary.

## Live Verification

The HTTP tests cover authorization, page filtering, selected log limits,
unconfirmed and stale Reset, and recovery of the original result after a
lost reply. The disposable K3s rehearsal exercises the real Broker route
and protected Platform provider with isolated project data.

## Follow-Up

Carry the exact Broker result into the existing Console work group.
Live activation follows the approved Epic release gates.
