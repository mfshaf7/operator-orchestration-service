---
security_evidence:
  review_areas:
    - identity
    - delivery
    - runtime
  workstreams:
    - WS-003
---

# Preserve project runtime custody through Delivery

## Summary

The authenticated Delivery Work Session API uses the existing saved-source
runtime for the currently admitted project and approved Platform setup.

## Classification

Epic #1384, Feature #1399 and stories #1401 and #1402. Landing Unit
`1384-custody-continuity`. Delivery editor integration follows in #1400.

## Ownership

Platform authorizes the exact project, setup and runtime effects. The Broker
binds the caller and operator to source custody and retains the original
command. Console consumes the bounded API.

## Root Cause

The Runtime's operating API only exposed Prototype source custody. Delivery
had a saved-source executor without the matching setup or command read path.

## Source Changes

Use the caller-bound Work Session and the exact Platform project admission
for Delivery. Preserve an existing Prototype setup and command history for a
compatible handoff. Command visibility requires the same project reference,
repository identity, app and dependency roots, environment, and custody.
Recipient Delivery sessions can observe original dispatched operations.
An undispatched predecessor intent grants no new dispatch authority. A
current source lease is required for a new run. Closing the Work Session
preserves the command and its linked Platform state.

## Artifact And Deployment Evidence

Real Git regression coverage verifies exact saved bytes, an incompatible
repository under the same storage key, an expired source lease, changed
admission, original lost-response recovery and closed-session readback.
The test uses a Platform transport double. See the reviewed composition
evidence for cross-owner and browser operation.

## Live Verification

Live activation is part of the approved Epic publication and follows the
Delivery editor integration and qualification checkpoints.

## Follow-Up

Roll back the Broker API attachment while retaining source sessions, original
command records and Platform-owned project data.
