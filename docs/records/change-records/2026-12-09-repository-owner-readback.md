---
security_evidence:
  review_areas: [delivery, identity, runtime]
  reviewed_artifacts:
    - src/app.js
    - src/proposal-workflow/service.js
    - src/repository-custody/service.js
    - src/repository-custody/store.js
    - src/repository-owner-bootstrap/preparation.js
    - src/repository-owner-bootstrap/runtime.js
    - docs/api/openapi.json
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Repository attachment and onboarding readback

## Summary

The Broker can restore an original repository attachment note and report
current readiness before the operator confirms a Proposal repository or
onboards repository controls.

## Classification

Broker owner maintenance under `repository-control-owner-readback`. The
Console maintenance consuming these responses lands after the Broker. The
existing installation owns credential and runtime activation.

## Ownership

The Broker owns repository custody and exact request readback. Proposal,
Inventory, Catalog and the repository control owner remain authoritative
for their records and eligibility checks.

## Root Cause

The custody result retained the approval digest. The original note was only
available to the submitting browser. The Console also had to infer readiness
without the same owner checks used at confirmation and onboarding.

## Source Changes

Retain the original note separately under the private installation custody
root. Read it only for a successful link request when the authenticated
operator, request, Proposal, immutable provider repository identity and
approval digest agree. Keep the note out of the register and receipt
projections. Earlier records without an original note continue to show that
the note is unavailable.

Use the existing confirmation and controls checks to report readiness.
The command handlers still enforce the same gates at submission.

## Artifact And Deployment Evidence

Build the landed Broker revision through the owner pipeline. The existing
Platform activation must bind the exact reviewed Broker and Console
composition and retain the preceding accepted revisions for rollback.

## Live Verification

Repository custody and Proposal service tests cover exact attachment recovery,
operator and repository binding, projection privacy, and confirmation
readiness. The browser tests exercise the corresponding UI with isolated
responses. Connected rehearsal and live readback are recorded separately.

## Follow-Up

Record composed Security acceptance and verify the connected workflow before
activation. Verify live readback against the exact activated revisions.
