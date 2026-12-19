---
security_evidence:
  review_areas: [delivery, runtime]
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Run the Studio closure checks with known test inputs

## Summary

- Date: 2026-12-19
- Short title: Run Studio closure checks with reviewed source

## Classification

Owner maintenance of repository validation. The service and its runtime
permissions are unchanged.

## Ownership

The workflow service tests closure decisions. Prototype Studio supplies the
reviewed example and its source tools. Security indexes this record.

## Root Cause

With no Studio checkout, the two integration cases reported skips. The default
test runner also treated a fixture module under the test directory as a case.

## Source Changes

The validation job fetches a fixed public Studio commit without persisted
credentials and exposes the directory only to the test step. The local tests
still support a checkout supplied by the developer and isolated clones for
writes. The existing test fixture directory holds the shared proof helper.

## Artifact And Deployment Evidence

Test and workflow sources only. No release or deployment.

## Live Verification

Run the repository suite with the pinned Studio checkout and verify that both
closure cases run. Without that checkout, verify that the two skips are visible.
No operator, service account or live project is needed.

## Follow-Up

Review the pinned Studio commit when changing the closure contract or its
example. Keep the test source outside the service image.
