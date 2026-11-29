---
security_evidence:
  review_areas: [identity, delivery, runtime]
  reviewed_artifacts:
    - src/app.js
    - src/delivery-art/work-session-store.js
    - src/delivery-art/work-session-service.js
    - src/delivery-service.js
    - src/platform-operation/source-credential-authority.js
    - test/delivery-art-work-session-service.test.js
    - test/source-credential-authority.test.js
  workstreams: [WS-007]
  notes: Scoped command acknowledgement retains the authenticated caller, exact work item, and request digest. Prospective access readback checks the current approved scope without issuing credentials.
---

# Recover interrupted Delivery Work Sessions

## Summary

Persist a new Work Session before exposing it, acknowledge an accepted
command under its original identity, and retain the saved review while
Platform confirms repository access closure.

## Classification

Broker source-behavior maintenance under Landing Unit
`maintenance-work-session-recovery-broker`. Release with the matching
Console maintenance so the operator can see the authoritative results.

## Ownership

The Broker owns session state and command receipts. Platform owns
repository access effects. The Console follows retained outcomes and
surfaces the next operator action.

## Root Cause

An interruption during initial file writes could leave an unreadable
session in the Delivery inventory. A slow command response could also
obscure its outcome, and a saved grant could look active after its
reviewed scope changed.

## Source Changes

- Publish initial session files together after durable staging. Continue
  inventory reads with an explicit package-level availability marker
  while preserving exact session and mutation validation.
- Let authenticated clients request early acknowledgement after durable
  acceptance. Retain the original command, pending publication evidence,
  and terminal receipt. Interrupted commands with uncertain effects
  require owner confirmation before retry.
- Read current source scope and credential renewal posture without
  issuing access. Perform existing authorization and lease checks again
  at the source mutation.
- Retain finalized review results when the access closure is pending or
  its reply is lost.

## OpenProject Form Boundary

The Delivery overview change is a read-only composition of existing Broker
session files. It adds no OpenProject write and keeps the existing form schema,
writability and allowedValues handling. The disposable owner rehearsal read the
actual Delivery package and saved plan using the existing governed contract.

## Artifact And Deployment Evidence

Review paired Broker and Console revisions through the existing Platform
composition and retain the prior accepted source and artifact for rollback.

## Live Verification

Focused owner and browser checks cover interrupted persistence, retained
command receipts, stale or renewable access, and closeout evidence.
The disposable OpenProject rehearsal recovered the original Prepare
result and read the saved Technical Plan from its registry. Full native
Start with the approved disposable source identity remains a publication
check.

## Follow-Up

Verify the affected Work Session paths in the live Console and its owner
readback after activation.
