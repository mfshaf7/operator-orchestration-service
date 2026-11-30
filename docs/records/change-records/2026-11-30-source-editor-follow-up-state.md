---
security_evidence:
  review_areas: [delivery, runtime]
  workstreams: [WS-007]
  reviewed_artifacts:
    - dev-integration/profiles/accepted-idea-delivery/scripts/run_delivery_source_executor.sh
    - test/devint-host-service-profile.test.js
  notes: Pass the already mounted Work Session state to the host source executor so it validates the next draft against the retained applied-source receipt. Existing repository and branch authorization still applies.
---

# Reopen Delivery source after the first commit

## Summary

The host source editor follows the accepted commit recorded in its Work
Session when an operator reopens an active branch.

## Classification

Broker host-runner maintenance under
`maintenance-source-editor-follow-up-state`. It supports the existing
Epic 1384 qualification workflow.

## Ownership

The Broker owns the Work Session state. The existing dev-integration
profile mounts that state into the Broker and launches the host source
executor.

## Root Cause

The host launcher omitted the Work Session state path. The executor
compared the current branch head with the original base after the first
edit even though the Work Session retained the applied commit receipt.

## Source Changes

Pass the host side of the existing state mount to the executor in
standalone and composed runs. Follow-up reads keep the source receipt,
clean worktree, exact branch, and repository scope checks.

## Artifact And Deployment Evidence

Review the exact owner revision and preserve the scoped runtime
selection used by the current Console.

## Live Verification

The launcher regression confirms the same state path in both profiles.
The live source readback check is to reopen the existing Work Session
after an applied commit and observe the retained head.

## Follow-Up

Use the exact existing Work Session and confirm its repository and branch
after activation.
