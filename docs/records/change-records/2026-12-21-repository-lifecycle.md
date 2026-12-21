---
security_evidence:
  review_areas: [identity, secrets, delivery, runtime]
  reviewed_artifacts:
    - contracts/repository-lifecycle/manifest.json
    - src/app.js
    - src/config.js
    - src/repository-custody/connections.js
    - src/repository-custody/contracts.js
    - src/repository-custody/service.js
    - src/repository-custody/store.js
    - src/repository-lifecycle/provider-client.js
    - src/repository-lifecycle/runtime.js
    - src/repository-lifecycle/service.js
    - src/repository-lifecycle/store.js
    - src/repository-lifecycle/wgcf-client.js
    - src/repository-owner-bootstrap/preparation.js
    - src/repository-owner-bootstrap/runtime.js
    - src/repository-owner-bootstrap/scaffold.js
    - src/repository-owner-bootstrap/service.js
    - src/repository-owner-bootstrap/store.js
    - test/repository-connections.test.js
    - test/repository-credential-rotation.test.js
    - test/repository-custody-http.test.js
    - test/repository-custody-service.test.js
    - test/repository-custody-store.test.js
    - test/repository-lifecycle-clients.test.js
    - test/repository-lifecycle-http.test.js
    - test/repository-lifecycle-runtime.test.js
    - test/repository-lifecycle-service.test.js
    - test/repository-owner-bootstrap-http.test.js
    - test/repository-owner-bootstrap-preparation.test.js
    - test/repository-owner-bootstrap-service.test.js
  findings: []
  risks: []
  workstreams: [WS-003, WS-005]
  notes: Security review 547 restricts archive and restore to one selected disposable repository in dev-integration. The final release review and installed verification are separate.
---

# Repository register, verification plans and lifecycle decisions

## Summary

Separate register rows from selection details. The operator retains the final decision.

## Classification

Repository Control maintenance for the local single-operator installation.

## Ownership

The operator workflow service owns the workflow, authorization checks and receipts.
The control fabric evaluates registered dependencies. Security owns the
source authorization and the separate decision on the exact release.

## Root Cause

The register assembled unnecessary details. A saved verification plan could change during review. The operator could not inspect history independently of the write service.

## Source Changes

Separate register rows from selection details. Keep private records private,
bind actions to current provider and registration evidence and recheck edits
against the saved verification plan. Read history independently. Require
explicit review and a dedicated connection for archive. Link restore to the
successful archive receipt and reconcile interrupted operations.

## Artifact And Deployment Evidence

[Security review 547](https://github.com/mfshaf7/security-architecture/blob/37aa36c3f6bf11abb3c0ab42427989aeb1286352/docs/reviews/components/2026-12-21-repository-lifecycle.md)
records the source conditions and the local rehearsal. Bind the merged
revisions, Platform tree and worker image before switching the installation.
Keep deletion, transfers, production and additional targets outside this scope.

## Live Verification

Pending the composed installation. Verify access scope, registration and
provider state. Through the Console, archive only the designated disposable
repository and restore it. Check both receipts and the final writable state.

## Follow-Up

Keep the installed verification in the walkthrough evidence. Stop on a
mismatch and reconcile provider state before retrying any interrupted action.
