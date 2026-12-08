---
security_evidence:
  review_areas: [delivery, runtime]
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Enforce the recorded Proposal source home

## Summary

The Broker admits a Prototype decision only with a Studio, existing repository,
or new repository source choice. Handoff uses the exact recorded route and
current repository confirmation.

## Classification

Broker owner maintenance under `proposal-current-route-owner-rule`. The
reviewed Console maintenance lands separately and activates with this change.

## Ownership

OpenProject retains Proposal decisions and events. The Broker validates commands
and records results. Prototype Studio and Delivery retain their target
application and receipt boundaries.

## Root Cause

The Console refused Prototype without a source home. The Broker accepted the
same choice and could record Handoff as ready. The Prototype receiver refused
that handoff because it required resolved custody.

## Source Changes

Validate the source-home choice and recorded route before any new mutation.
Preserve recovery of the original command, read-only history and the valid
Delivery route for work that needs no repository. Keep the existing caller,
repository readiness and target bindings.

## Live Verification

The admitted disposable OpenProject rehearsal proved that the candidate Broker
refused the invalid Prototype decision without advancing the record version.
Through the candidate Console, the same Proposal recovered its original capture,
recorded a valid Delivery decision, then opened the resulting Work Design item
with the matching Intake receipt. The owner regression covers a forged
replacement route and a legacy invalid ready Handoff.

## Artifact And Deployment Evidence

Build the approved Broker revision with the existing owner pipeline. Inspect
the exact accepted Broker and Console composition through Platform before
reporting live operation. The preceding accepted composition remains the
rollback reference.

## Follow-Up

Verify the published Proposal routes and retain the rehearsal and activation
evidence before beginning the Repository Control walkthrough repairs.
