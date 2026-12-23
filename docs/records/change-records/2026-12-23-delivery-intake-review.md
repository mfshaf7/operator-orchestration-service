---
security_evidence:
  review_areas: [identity, secrets, delivery, runtime]
  reviewed_artifacts:
    - src/app.js
    - src/runtime.js
    - src/delivery-ingress/intake-review.js
    - src/delivery-ingress/intake-routes.js
    - src/delivery-ingress/prototype-application-service.js
    - src/proposal-workflow/service.js
    - src/idea-service.js
    - test/openproject-client.test.js
    - test/intake-review.test.js
    - test/delivery-intake-register.test.js
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Review Delivery requests before starting work

## Summary

Queue Proposal and Prototype handoffs until an authorized operator accepts
them. Existing Delivery records retain their original history.

## Classification

Operator-approved maintenance of the local Delivery workflow. The service,
Console and checkpoint runner have separate deployment boundaries.

## Ownership

The service owns requests, decisions and recovery. Source workflows validate
the submitted version and return the original target receipt. Platform owns
private persistence and backup. The Console presents these decisions.

## Root Cause

Submission immediately created work. The operator had no opportunity to
decline it before creating the Epic.

## Source Changes

Bind the actor to the trusted caller. Recheck authority and source state
before applying, serialize competing decisions and retain the original
reviewer during recovery. Reject stale retries. A sender can withdraw a
pending request. No request payload belongs in a list, audit log or receipt.
See the [operator procedure](../../operations/delivery-workflow-operator-surface.md).

## Artifact And Deployment Evidence

Protect the local request database in the Platform checkpoint first. Pause
submissions during the service and Console switch. Keep the private store
and reconcile open decisions before rollback to the prior pair.

## Live Verification

On 23 December 2026 the live OpenProject create form schema returned HTTP
200. Type and status were writable with Epic and new in allowedValues.
PM² Phase was writable with Initiating available. Owner Repo, Origin Idea
Ref and Target PI were writable. This check created no work package.

The local contract and recovery tests exercise both routes. Verify installed
reads separately from isolated decision checks. A successful submission
alone does not prove an Epic exists.

## Follow-Up

After an interrupted acceptance, inspect the original source and target
receipt before retrying the same request. Never resubmit it as new work.
